import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const makeState = () => ({
  leases: new Map<string, { semaphore: Semaphore.Semaphore; users: number }>(),
  reservations: new Set<Reservation>(),
  reservationReleased: Deferred.makeUnsafe<void>(),
});

declare const BASKULE_WORKERD: boolean | undefined;

const WorkspaceLeases = Context.Reference<ReturnType<typeof makeState>>(
  "t3/workspace/WorkspaceLeases",
  {
    defaultValue: () => {
      if (typeof BASKULE_WORKERD !== "undefined" && BASKULE_WORKERD) {
        throw new Error("SpaceCell requires its own workspace leases");
      }
      return makeState();
    },
  },
);

export const layer = Layer.effect(WorkspaceLeases, Effect.sync(makeState));

export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(WorkspaceLeases, ({ leases }) => {
    const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    leases.set(cwd, lease);
    lease.users++;
    return lease.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lease.users--;
          if (lease.users === 0) leases.delete(cwd);
        }),
      ),
    );
  });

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
  state: ReturnType<typeof makeState>,
  path: Path.Path,
  reservation: Reservation,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of state.reservations) {
      if (conflicts(path, held, reservation)) {
        return Deferred.await(state.reservationReleased).pipe(
          Effect.andThen(reserve(state, path, reservation)),
        );
      }
    }
    state.reservations.add(reservation);
    return Effect.void;
  });

const release = (state: ReturnType<typeof makeState>, reservation: Reservation) =>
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
      const canonical = yield* canonicalize(fileSystem, path, cwd);
      const reservation: Reservation = { cwd: canonical, kind };
      return yield* reserve(state, path, reservation).pipe(
        Effect.andThen(effect),
        Effect.ensuring(release(state, reservation)),
      );
    });

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");
