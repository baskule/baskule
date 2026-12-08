import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { systemError } from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const encodeLaunch = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      args: Schema.Array(Schema.String),
      cwd: Schema.optional(Schema.String),
      env: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);

export const makePiSpawner = (fetchAgent: (request: Request) => Promise<Response>) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand" || command.command !== "pi" || command.options.shell) {
        return yield* systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: "Only embedded Pi runs in a space cell.",
          pathOrDescriptor: "command" in command ? command.command : "pipeline",
        });
      }
      const url = `http://agent/pi/${SecureRandom.uuidV4Unsafe()}`;
      const ioError = (method: string, cause: unknown) =>
        systemError({ _tag: "Unknown", module: "ChildProcess", method, cause });
      const call = (method: string, body?: string | ReadableStream<Uint8Array>) =>
        Effect.tryPromise({
          try: () =>
            fetchAgent(
              new Request(url, {
                method,
                ...(body === undefined ? {} : { body }),
                ...(body instanceof ReadableStream && { duplex: "half" }),
              }),
            ),
          catch: (cause) => ioError(method, cause),
        });
      const env = command.options.env ?? {};
      const launch = yield* encodeLaunch({
        args: command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg))),
        cwd: command.options.cwd,
        env: Object.fromEntries(
          Object.entries(env).flatMap(([key, value]) =>
            key.startsWith("T3_") && typeof value === "string" ? [[key, value]] : [],
          ),
        ),
      }).pipe(Effect.mapError((cause) => ioError("spawn", cause)));
      const response = yield* call("POST", launch);
      if (!response.ok || !response.body) {
        return yield* ioError("spawn", `Pi host returned HTTP ${response.status}`);
      }

      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const exitCode = response.headers.get("x-pi-exit-code");
      const stdout = Stream.fromReadableStream({
        evaluate: () => response.body!,
        onError: (cause) => ioError("read", cause),
      }).pipe(Stream.ensuring(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))));
      let stopped = false;
      const kill = () =>
        Effect.suspend(() => {
          if (exitCode !== null || stopped) return Effect.void;
          stopped = true;
          return call("DELETE").pipe(
            Effect.asVoid,
            Effect.ensuring(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))),
          );
        });
      yield* Effect.addFinalizer(() => kill().pipe(Effect.ignore));
      if (exitCode !== null)
        yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(Number(exitCode)));

      return ChildProcessSpawner.makeHandle({
        // Zero identifies an in-cell handle, which has no native process group.
        pid: ChildProcessSpawner.ProcessId(0),
        exitCode: Deferred.await(exited),
        exitStatus: Deferred.await(exited).pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        kill,
        stdin:
          exitCode === null
            ? Sink.forEach((chunk: Uint8Array) =>
                call(
                  "PUT",
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(chunk);
                      controller.close();
                    },
                  }),
                ).pipe(
                  Effect.flatMap((result) =>
                    result.ok
                      ? Effect.void
                      : ioError("write", `Pi host returned HTTP ${result.status}`),
                  ),
                ),
              )
            : Sink.drain,
        stdout,
        stderr: Stream.empty,
        all: stdout,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
