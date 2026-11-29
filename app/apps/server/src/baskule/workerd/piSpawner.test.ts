import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

import { makePiSpawner } from "./piSpawner.ts";

describe("in-cell Pi spawner", () => {
  it.live("sends stdin while stdout is open and stops the process on scope close", () => {
    const answer = new TextEncoder().encode('{"type":"response","success":true}\n');
    const body = new TransformStream<Uint8Array>();
    const writer = body.writable.getWriter();
    const methods: string[] = [];
    const spawner = makePiSpawner(async (request) => {
      methods.push(request.method);
      if (request.method === "POST") return new Response(body.readable);
      if (request.method === "PUT") {
        expect(await request.text()).toBe('{"type":"get_state"}\n');
        void writer.write(answer);
      }
      if (request.method === "DELETE") await writer.close().catch(() => {});
      return new Response(null, { status: 204 });
    });

    return Effect.gen(function* () {
      const line = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(ChildProcess.make("pi", ["--mode", "rpc"]));
          yield* Stream.make(new TextEncoder().encode('{"type":"get_state"}\n')).pipe(
            Stream.run(child.stdin),
          );
          return yield* child.stdout.pipe(Stream.decodeText(), Stream.runHead);
        }),
      );
      expect(line).toMatchObject({ _tag: "Some", value: new TextDecoder().decode(answer) });
      expect(methods).toEqual(["POST", "PUT", "DELETE"]);
    });
  });

  it.live("returns a finite process exit code and refuses other executables", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawner = makePiSpawner(
          async () => new Response("1.7.0\n", { headers: { "x-pi-exit-code": "0" } }),
        );
        const child = yield* spawner.spawn(ChildProcess.make("pi", ["--version"]));
        expect(yield* child.exitCode).toBe(0);
        expect(yield* child.stdout.pipe(Stream.decodeText(), Stream.runCollect)).toEqual([
          "1.7.0\n",
        ]);
        const denied = yield* spawner.spawn(ChildProcess.make("bash", [])).pipe(Effect.flip);
        expect(denied.reason._tag).toBe("NotFound");
      }),
    ),
  );
});
