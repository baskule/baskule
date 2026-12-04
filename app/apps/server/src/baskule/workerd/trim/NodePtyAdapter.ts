import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { PtyAdapter } from "@t3tools/shared/PtyAdapter";

export const layer = Layer.succeed(PtyAdapter, {
  spawn: Effect.fn("PtyAdapter.spawn")(function* () {
    return yield* Effect.die("Native terminal spawning is unavailable in a SpaceCell.");
  }),
});
