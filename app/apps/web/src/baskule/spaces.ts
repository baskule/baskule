// baskule: spaces use same-origin PrimaryConnectionRegistration entries under /s/<id>/.
// The session cookie authenticates them without pairing.
import { PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import {
  EnvironmentSupervisor,
  type PlatformConnectionRegistration,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { deriveWsBaseUrl } from "@t3tools/client-runtime/environment";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import { useSyncExternalStore } from "react";

import { closeThreadPopoutsOutside } from "../threadPopoutStore";
import type { BaskuleMe, BaskuleSpace } from "./api";
import { spaceBaseUrl } from "./api";
import { takeStartupSpace } from "./startup";
import {
  readBaskuleMe,
  refreshBaskuleMe,
  subscribeBaskuleMe,
  watchBaskuleSession,
} from "./session";

export interface SpaceEnvironment {
  readonly space: BaskuleSpace;
  readonly environmentId: EnvironmentId;
}

/** Membership order is personal first; connection arrival must not change the picker order. */
export function orderEnvironmentsBySpace<T extends { readonly environmentId: EnvironmentId }>(
  environments: readonly T[],
  spaces: readonly SpaceEnvironment[],
): T[] {
  const order = new Map(spaces.map(({ environmentId }, index) => [environmentId, index]));
  return environments.toSorted(
    (a, b) =>
      (order.get(a.environmentId) ?? spaces.length) - (order.get(b.environmentId) ?? spaces.length),
  );
}

/** Keep space order stable while preserving the discussion order within each space. */
export function groupThreadsBySpace<T extends { readonly environmentId: EnvironmentId }>(
  threads: readonly T[],
  environments: readonly SpaceEnvironment[],
): T[] {
  const groups = new Map<EnvironmentId, T[]>();
  for (const { environmentId } of environments) groups.set(environmentId, []);
  for (const thread of threads) {
    const group = groups.get(thread.environmentId);
    if (group) group.push(thread);
    else groups.set(thread.environmentId, [thread]);
  }
  return [...groups.values()].flat();
}

let spaceEnvironments: ReadonlyArray<SpaceEnvironment> = [];
const listeners = new Set<() => void>();

function publish(next: ReadonlyArray<SpaceEnvironment>) {
  if (JSON.stringify(next) === JSON.stringify(spaceEnvironments)) return;
  spaceEnvironments = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const readSpaceEnvironments = () => spaceEnvironments;

export function useSpaceEnvironments(): ReadonlyArray<SpaceEnvironment> {
  return useSyncExternalStore(subscribe, readSpaceEnvironments, readSpaceEnvironments);
}

/** Connection completion order must never turn a team space into the default for a new chat. */
export function primarySpaceEnvironmentId(
  spaces: ReadonlyArray<SpaceEnvironment>,
  registered: ReadonlyMap<EnvironmentId, unknown>,
): EnvironmentId | null {
  const personal = spaces.find(({ space }) => space.kind === "personal");
  return personal && registered.has(personal.environmentId) ? personal.environmentId : null;
}

export function spaceForEnvironment(
  environments: ReadonlyArray<SpaceEnvironment>,
  environmentId: EnvironmentId | null | undefined,
): BaskuleSpace | null {
  if (!environmentId) return null;
  return environments.find((entry) => entry.environmentId === environmentId)?.space ?? null;
}

/** The space of an environment, or null outside the Baskule hosted build. */
export function useSpaceForEnvironment(
  environmentId: EnvironmentId | null | undefined,
): BaskuleSpace | null {
  return spaceForEnvironment(useSpaceEnvironments(), environmentId);
}

export function spaceRegistration(
  origin: string,
  space: BaskuleSpace,
  environmentId: EnvironmentId,
  socketOrigin = origin,
): PrimaryConnectionRegistration {
  const httpBaseUrl = spaceBaseUrl(origin, space.base);
  return new PrimaryConnectionRegistration({
    target: new PrimaryConnectionTarget({
      environmentId,
      label: space.name,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(spaceBaseUrl(socketOrigin, space.base)),
      baskuleSpace: true,
    }),
  });
}

/** The environment id of a space is its server's descriptor; it never changes, so it is cached. */
const environmentIdBySpace = new Map<string, EnvironmentId>();

const initialDescriptors = new WeakMap<PrimaryConnectionTarget, ExecutionEnvironmentDescriptor>();
const initialShells = new WeakMap<PrimaryConnectionTarget, unknown>();

export function takeInitialSpaceShell(target: PrimaryConnectionTarget): unknown {
  const cached = initialShells.get(target);
  initialShells.delete(target);
  return cached;
}

export function takeInitialSpaceDescriptor(target: PrimaryConnectionTarget) {
  const cached = initialDescriptors.get(target);
  initialDescriptors.delete(target);
  return cached;
}

const retryWakeups = Stream.callback<void>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const online = () => Queue.offerUnsafe(queue, undefined);
      const visible = () => {
        if (document.visibilityState === "visible") online();
      };
      window.addEventListener("online", online);
      document.addEventListener("visibilitychange", visible);
      return () => {
        window.removeEventListener("online", online);
        document.removeEventListener("visibilitychange", visible);
      };
    }),
    (unsubscribe) => Effect.sync(unsubscribe),
  ).pipe(Effect.asVoid),
);

const retryWhenReachable = Effect.fnUntraced(function* <A, E, R>(request: Effect.Effect<A, E, R>) {
  for (let failureCount = 0; ; failureCount++) {
    const result = yield* Effect.result(request);
    if (result._tag === "Success") return result.success;
    const delay = EnvironmentSupervisor.baskuleSpaceRetryDelayMs(failureCount, yield* Random.next);
    yield* Effect.race(Stream.runHead(retryWakeups).pipe(Effect.asVoid), Effect.sleep(delay));
  }
});

const resolveDescriptor = (origin: string, space: BaskuleSpace, slots: Semaphore.Semaphore) =>
  retryWhenReachable(
    slots.withPermit(
      fetchRemoteEnvironmentDescriptor({ httpBaseUrl: spaceBaseUrl(origin, space.base) }),
    ),
  ).pipe(Effect.provide(FetchHttpClient.layer));

/** A confirmed membership loss must also leave the open chat, not just remove its sidebar row. */
export function activeSpaceWasRemoved(
  previous: ReadonlyArray<SpaceEnvironment>,
  allowed: ReadonlyArray<BaskuleSpace>,
  pathname: string,
): boolean {
  return previous.some(
    ({ space, environmentId }) =>
      pathname.startsWith(`/${encodeURIComponent(environmentId)}/`) &&
      !allowed.some((entry) => entry.id === space.id),
  );
}

const buildRegistrations = (me: BaskuleMe | null) =>
  Stream.callback<ReadonlyArray<PlatformConnectionRegistration>>((queue) =>
    Effect.gen(function* () {
      const spaces = me?.spaces ?? [];
      if (me && activeSpaceWasRemoved(spaceEnvironments, spaces, window.location.pathname)) {
        // A full navigation clears the mounted conversation and its actionable composer immediately.
        yield* Effect.try({
          try: () => window.sessionStorage.setItem("baskule:space-access-removed", "1"),
          catch: () => "session-storage-unavailable" as const,
        }).pipe(Effect.ignore);
        window.location.replace("/");
        yield* Queue.end(queue);
        return;
      }

      // Every space with an open chat has a known environment, so what is not listed here was left.
      closeThreadPopoutsOutside(
        new Set(
          spaces.flatMap((space) => {
            const environmentId = environmentIdBySpace.get(space.id);
            return environmentId === undefined ? [] : [environmentId];
          }),
        ),
      );

      const origin = window.location.origin;
      const socketOrigin = window.desktopBridge?.getBaskuleServer?.() ?? origin;
      // Leave room for app requests while several cold spaces are starting.
      // Only a descriptor attempt holds a slot. Its retry joins behind pending spaces.
      const slots = yield* Semaphore.make(4);
      const emit = (discovered?: ExecutionEnvironmentDescriptor, shell?: unknown) => {
        const reachable = spaces.flatMap((space) => {
          const environmentId = environmentIdBySpace.get(space.id);
          return environmentId === undefined ? [] : [{ space, environmentId }];
        });
        publish(reachable);
        const registrations = reachable.map(({ space, environmentId }) => {
          const registration = spaceRegistration(origin, space, environmentId, socketOrigin);
          if (discovered?.environmentId === environmentId) {
            initialDescriptors.set(registration.target, discovered);
            if (shell !== undefined) initialShells.set(registration.target, shell);
          }
          return registration;
        });
        Queue.offerUnsafe(queue, registrations);
      };
      emit();
      yield* Effect.forEach(
        spaces.filter(({ id }) => !environmentIdBySpace.has(id)),
        Effect.fnUntraced(function* (space: BaskuleSpace) {
          const startup = takeStartupSpace(space.id);
          const earlyDescriptor = startup
            ? yield* Effect.promise(() => startup.descriptor).pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(Schema.toCodecJson(ExecutionEnvironmentDescriptor)),
                ),
                Effect.orElseSucceed(() => undefined),
              )
            : undefined;
          const descriptor = earlyDescriptor ?? (yield* resolveDescriptor(origin, space, slots));
          const shell =
            earlyDescriptor && startup ? yield* Effect.promise(() => startup.shell) : undefined;
          environmentIdBySpace.set(space.id, descriptor.environmentId);
          emit(descriptor, shell);
        }),
        { concurrency: "unbounded", discard: true },
      );
      yield* Queue.end(queue);
    }),
  );

const sessionChanges = Stream.callback<BaskuleMe | null>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const emit = () => Queue.offerUnsafe(queue, readBaskuleMe());
      const unsubscribe = subscribeBaskuleMe(emit);
      emit();
      return unsubscribe;
    }),
    (unsubscribe) => Effect.sync(unsubscribe),
  ).pipe(Effect.asVoid),
);

export const layerSpaceConnectionSource = Layer.sync(
  PlatformConnectionSource.PlatformConnectionSource,
  () => {
    watchBaskuleSession();
    return PlatformConnectionSource.PlatformConnectionSource.of({
      registrations: sessionChanges.pipe(
        Stream.drainFork(
          Stream.fromEffect(
            Effect.suspend(() =>
              readBaskuleMe() === null
                ? retryWhenReachable(
                    Effect.tryPromise({
                      try: () => refreshBaskuleMe(),
                      catch: () => "session-unavailable" as const,
                    }),
                  )
                : Effect.void,
            ),
          ),
        ),
        Stream.changesWith(
          (left, right) =>
            left?.user.id === right?.user.id &&
            JSON.stringify(left?.spaces) === JSON.stringify(right?.spaces),
        ),
        Stream.switchMap(buildRegistrations),
        Stream.changesWith(
          (left, right) =>
            left.length === right.length &&
            left.every(
              (registration, index) =>
                JSON.stringify(registration) === JSON.stringify(right[index]),
            ),
        ),
      ),
    });
  },
);
