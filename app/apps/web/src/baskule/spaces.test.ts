import {
  BASKULE_RELEASE,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ThreadId,
} from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import { PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it, vi } from "vite-plus/test";
import { closeThreadPopoutsOutside, useThreadPopoutStore } from "../threadPopoutStore";
import { baskuleApi, type BaskuleMe } from "./api";
import * as session from "./session";
import {
  activeSpaceWasRemoved,
  groupThreadsBySpace,
  layerSpaceConnectionSource,
  orderEnvironmentsBySpace,
  primarySpaceEnvironmentId,
  spaceRegistration,
  takeInitialSpaceDescriptor,
} from "./spaces";

const team = { id: "team", name: "Team", kind: "team", role: "member", base: "/s/team" } as const;
const personal = {
  id: "personal",
  name: "Personal",
  kind: "personal",
  role: "owner",
  base: "/s/personal",
} as const;
const previous = [
  { space: team, environmentId: EnvironmentId.make("team-env") },
  { space: personal, environmentId: EnvironmentId.make("personal-env") },
];

const me: BaskuleMe = {
  authentication: { mode: "authenticated", password: true, providers: [] },
  user: { id: "ada", name: "Ada", email: "ada@baskule.test", role: "member" },
  organizationName: null,
  spaces: [personal],
  canCreateSpaces: false,
  voiceInput: false,
};

function descriptor(environmentId: string) {
  return Response.json({
    environmentId,
    label: environmentId,
    platform: { os: "linux", arch: "x64" },
    serverVersion: BASKULE_RELEASE.version,
    minClient: BASKULE_RELEASE.minClient,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: { repositoryIdentity: true },
  });
}

effectIt.effect(
  "recovers spaces after the initial session request fails without a page refresh",
  () =>
    Effect.gen(function* () {
      using cleanup = new DisposableStack();
      cleanup.defer(() => {
        session.__setBaskuleMeForTests(null);
        vi.unstubAllGlobals();
      });
      session.__setBaskuleMeForTests(null);
      vi.stubGlobal(
        "window",
        Object.assign(new EventTarget(), {
          location: { origin: "https://baskule.test", pathname: "/" },
        }),
      );
      vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
      using watcher = vi.spyOn(session, "watchBaskuleSession").mockImplementation(() => undefined);
      using request = vi.spyOn(baskuleApi, "me").mockRejectedValue(new Error("offline"));
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(descriptor("personal-env"));
      const initial = yield* Deferred.make<void>();
      const recovered = yield* Effect.gen(function* () {
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        return yield* source.registrations.pipe(
          Stream.tap(() => Deferred.succeed(initial, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );
      }).pipe(
        Effect.provide(layerSpaceConnectionSource),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      yield* Deferred.await(initial);
      request.mockClear().mockResolvedValue(me);
      yield* TestClock.adjust("400 millis");
      expect(request).toHaveBeenCalled();
      const registrations = yield* Fiber.join(recovered);
      expect(
        registrations.map((entries) => entries.map((entry) => entry.target.environmentId)),
      ).toEqual([[], [EnvironmentId.make("personal-env")]]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(watcher).toHaveBeenCalledTimes(1);
    }),
);

effectIt.effect("publishes a reachable team while Personal is still waking up", () =>
  Effect.gen(function* () {
    using cleanup = new DisposableStack();
    cleanup.defer(() => {
      session.__setBaskuleMeForTests(null);
      vi.unstubAllGlobals();
    });
    const sleeping = { ...personal, base: "/s/sleeping", id: "sleeping" };
    session.__setBaskuleMeForTests({ ...me, spaces: [sleeping, team] });
    vi.stubGlobal("window", { location: { origin: "https://baskule.test", pathname: "/" } });
    using _watcher = vi.spyOn(session, "watchBaskuleSession").mockImplementation(() => undefined);
    const personalResponse = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((input) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.includes("/s/sleeping/")
        ? personalResponse.promise
        : Promise.resolve(descriptor("team-env"));
    });
    yield* Effect.gen(function* () {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      const registered = yield* source.registrations.pipe(
        Stream.filter((entries) => entries.length > 0),
        Stream.tap((entries) =>
          Effect.sync(() => {
            if (entries.length !== 1) return;
            const target = entries[0]!.target;
            expect(target.environmentId).toBe("team-env");
            expect(target._tag).toBe("PrimaryConnectionTarget");
            if (target._tag === "PrimaryConnectionTarget") {
              expect(takeInitialSpaceDescriptor(target)?.environmentId).toBe("team-env");
              expect(takeInitialSpaceDescriptor(target)).toBeUndefined();
            }
            personalResponse.resolve(descriptor("sleeping-env"));
          }),
        ),
        Stream.take(2),
        Stream.runCollect,
      );
      expect(registered[1]?.map(({ target }) => target.environmentId)).toEqual([
        "sleeping-env",
        "team-env",
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
    }).pipe(
      Effect.provide(layerSpaceConnectionSource),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

describe("Run on space order", () => {
  const acme = { ...team, id: "acme", name: "Acme", base: "/s/acme" };
  const lab = { ...team, id: "lab", name: "Lab", base: "/s/lab" };
  const memberships = [personal, acme, lab].map((space) => ({
    space,
    environmentId: EnvironmentId.make(`${space.id}-env`),
  }));

  it("keeps Personal then team membership order for every connection arrival order", () => {
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]) {
      const options = order.map((index, arrival) => ({
        environmentId: memberships[index]!.environmentId,
        isPrimary: arrival === 0,
        label: memberships[index]!.space.name,
      }));
      const original = [...options];
      expect(orderEnvironmentsBySpace(options, memberships).map((option) => option.label)).toEqual([
        "Personal",
        "Acme",
        "Lab",
      ]);
      expect(options).toEqual(original);
    }
  });

  it("keeps available teams in membership order while Personal is disconnected", () => {
    const options = [memberships[2]!, memberships[1]!];
    expect(orderEnvironmentsBySpace(options, memberships)).toEqual([
      memberships[1],
      memberships[2],
    ]);
    expect(orderEnvironmentsBySpace([], memberships)).toEqual([]);
  });
});

it("keeps Personal primary when a team registers first, waiting until Personal is registered", () => {
  const registered = new Map([[previous[0]!.environmentId, {}]]);
  expect(primarySpaceEnvironmentId(previous, registered)).toBeNull();
  registered.set(previous[1]!.environmentId, {});
  expect(primarySpaceEnvironmentId(previous, registered)).toBe(previous[1]!.environmentId);
  expect(primarySpaceEnvironmentId([], registered)).toBeNull();
});

describe("space discussion groups", () => {
  it("uses membership order and keeps the existing order within each space", () => {
    const threads = [
      { id: "personal-new", environmentId: previous[1]!.environmentId },
      { id: "team-new", environmentId: previous[0]!.environmentId },
      { id: "personal-old", environmentId: previous[1]!.environmentId },
      { id: "team-old", environmentId: previous[0]!.environmentId },
    ];
    expect(groupThreadsBySpace(threads, previous).map((thread) => thread.id)).toEqual([
      "team-new",
      "team-old",
      "personal-new",
      "personal-old",
    ]);
    expect(threads[0]!.id).toBe("personal-new");
  });

  it("keeps discussions while a space's registration is temporarily missing", () => {
    const threads = [
      { id: "waiting", environmentId: EnvironmentId.make("waiting-env") },
      { id: "personal", environmentId: previous[1]!.environmentId },
    ];
    expect(groupThreadsBySpace(threads, previous).map((thread) => thread.id)).toEqual([
      "personal",
      "waiting",
    ]);
    expect(groupThreadsBySpace([], previous)).toEqual([]);
  });
});

describe("revoked active space", () => {
  it("leaves an open chat when its space is removed", () => {
    expect(activeSpaceWasRemoved(previous, [personal], "/team-env/chat-id")).toBe(true);
  });
  it("keeps an allowed space even if its server is unreachable", () => {
    expect(activeSpaceWasRemoved(previous, [personal, team], "/team-env/chat-id")).toBe(false);
  });
  it("does not disturb another space or an admin page", () => {
    expect(activeSpaceWasRemoved(previous, [personal], "/personal-env/chat-id")).toBe(false);
    expect(activeSpaceWasRemoved(previous, [personal], "/admin")).toBe(false);
  });
});

it("closes the thread windows of a space that was left and keeps the others", () => {
  const popout = (environmentId: string) => ({
    key: `${environmentId}:chat`,
    name: environmentId,
    threadRef: {
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make("chat"),
    },
    window: { close: vi.fn() } as unknown as Window,
    chat: {} as HTMLElement,
    popups: {} as HTMLElement,
    ChatView: (() => null) as never,
    stopMirroringStyles: vi.fn(),
  });
  const left = popout("team-env");
  const kept = popout("personal-env");
  useThreadPopoutStore.setState({ popouts: [left, kept] });
  closeThreadPopoutsOutside(new Set([EnvironmentId.make("personal-env")]));
  expect(useThreadPopoutStore.getState().popouts).toEqual([kept]);
  expect(left.window.close).toHaveBeenCalledOnce();
  expect(kept.window.close).not.toHaveBeenCalled();
  useThreadPopoutStore.setState({ popouts: [] });
});

it("keeps desktop HTTP on the bundled scheme and sockets on the hosted installation", () => {
  const registration = spaceRegistration(
    "baskule://app",
    team,
    EnvironmentId.make("team-env"),
    "https://cloud.example",
  );
  expect(registration.target.httpBaseUrl).toBe("baskule://app/s/team/");
  expect(registration.target.wsBaseUrl).toBe("wss://cloud.example/s/team/");
  expect(
    spaceRegistration("https://cloud.example", team, EnvironmentId.make("team-env")).target
      .wsBaseUrl,
  ).toBe("wss://cloud.example/s/team/");
});
