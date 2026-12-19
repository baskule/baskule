import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;

type LeaseMap = Map<string, { semaphore: Semaphore.Semaphore; users: number }>;

// baskule: workerd shares one isolate across spaces, so each space owns its lease state.
const makeState = () => ({
  workspace: new Map() as LeaseMap,
  checkout: new Map() as LeaseMap,
  terminal: new Map() as LeaseMap,
  turnStart: new Map() as LeaseMap,
  reservations: new Set<Reservation>(),
  reservationReleased: Deferred.makeUnsafe<void>(),
});
type State = ReturnType<typeof makeState>;

declare const BASKULE_WORKERD: boolean | undefined;

const WorkspaceLeases = Context.Reference<State>("t3/workspace/WorkspaceLeases", {
  defaultValue: () => {
    if (typeof BASKULE_WORKERD !== "undefined" && BASKULE_WORKERD) {
      throw new Error("SpaceCell requires its own workspace leases");
    }
    return makeState();
  },
});

export const layer = Layer.effect(WorkspaceLeases, Effect.sync(makeState));

const makeKeyedLease =
  (kind: "workspace" | "checkout" | "terminal" | "turnStart") =>
  <A, E, R>(cwd: string, permits: number, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(WorkspaceLeases, (state) => {
      const leases = state[kind];
      const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(EXCLUSIVE), users: 0 };
      leases.set(cwd, lease);
      lease.users++;
      return lease.semaphore
        .withPermits(permits)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lease.users--;
              if (lease.users === 0) leases.delete(cwd);
            }),
          ),
        );
    });

const workspaceLease = makeKeyedLease("workspace");
const checkoutLease = makeKeyedLease("checkout");
const terminalLease = makeKeyedLease("terminal");
const turnStartLease = makeKeyedLease("turnStart");

/** Exclusive over the folder: for work that removes, recreates or rewrites it. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => workspaceLease(cwd, EXCLUSIVE, effect);

/** Waits out exclusive holders of the folder; shared holders never wait on each other. */
const withSharedWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => workspaceLease(cwd, 1, effect);

// Turn startup can recreate the checkout. Keep it apart from terminal startup
// and local Git changes, but let it overlap publishing an already prepared branch.
export const withTurnStartLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => withSharedWorkspaceLease(cwd, turnStartLease(cwd, EXCLUSIVE, effect));

export type WithLocalChanges = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

// Keep the branch stable and the directory alive through push and PR creation.
export const withGitActionLease = <A, E, R>(
  cwd: string,
  run: (local: WithLocalChanges) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withSharedWorkspaceLease(
    cwd,
    checkoutLease(
      cwd,
      EXCLUSIVE,
      run((effect) => turnStartLease(cwd, 1, effect)),
    ),
  );

// A branch switch may already have passed its idle check. Reserve it before
// waiting for a push, so a later turn cannot start on the outgoing branch.
export const withGitCheckoutLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withSharedWorkspaceLease(cwd, turnStartLease(cwd, 1, checkoutLease(cwd, EXCLUSIVE, effect)));

// Terminal startup can recreate a removed worktree, so opens on one path exclude
// each other; they hold the folder shared so they do not wait for Git work.
export const withTerminalLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  terminalLease(cwd, EXCLUSIVE, withSharedWorkspaceLease(cwd, turnStartLease(cwd, 1, effect)));

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly cwd: string;
  readonly kind: "restore" | "turn-start";
}

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  (a.kind === "restore" || b.kind === "restore") &&
  (contains(path, a.cwd, b.cwd) || contains(path, b.cwd, a.cwd));

const reserve = (
  state: State,
  path: Path.Path,
  reservation: Reservation,
  tracker: Quiescence.QuiescenceTracker,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of state.reservations) {
      if (conflicts(path, held, reservation)) {
        return tracker
          .waiting(Deferred.await(state.reservationReleased))
          .pipe(Effect.andThen(reserve(state, path, reservation, tracker)));
      }
    }
    state.reservations.add(reservation);
    return Effect.void;
  });

const release = (state: State, reservation: Reservation) =>
  Effect.sync(() => {
    if (!state.reservations.delete(reservation)) return;
    const released = state.reservationReleased;
    state.reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalize(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const state = yield* WorkspaceLeases;
      const tracker = yield* Quiescence.Quiescence;
      const canonical = yield* canonicalize(fileSystem, path, cwd);
      const reservation: Reservation = { cwd: canonical, kind };
      return yield* reserve(state, path, reservation, tracker).pipe(
        Effect.andThen(effect),
        Effect.ensuring(release(state, reservation)),
      );
    });

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");
