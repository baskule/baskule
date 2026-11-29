import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as DoSql from "./doSqlClient.ts";
import { makeSpaceFileSystem } from "./fileSystem.ts";
import { makePiSessionFiles } from "./piSessionFiles.ts";
import { makeFakeDoStorage } from "./testing/fakeDoStorage.ts";

describe("Pi SQLite session files", () => {
  it.live("persists chunked sessions across clients and exposes the same path to T3", () =>
    Effect.gen(function* () {
      const storage = makeFakeDoStorage();
      const { client } = yield* DoSql.make(storage);
      const baseDir = "/baskule/spaces/example";
      const sandboxRoot = "/sandbox";
      const chatsRoot = "/sandbox/space/chats";
      const path = `${baseDir}/userdata/pi/sessions/turn.jsonl`;
      const data = Buffer.from("a".repeat(2_200_000) + "\n");
      const writer = makePiSessionFiles(storage, client, baseDir);
      expect(yield* Effect.promise(() => writer.read(path))).toBeUndefined();
      yield* Effect.promise(() => writer.write(path, data));
      const reader = makePiSessionFiles(storage, client, baseDir);
      expect(Buffer.from((yield* Effect.promise(() => reader.read(path))) ?? [])).toEqual(data);
      const t3 = makeSpaceFileSystem({
        storage,
        baseDir,
        sandboxRoot,
        chatsRoot,
        computer: undefined,
      });
      expect(Buffer.from(yield* Effect.promise(() => t3.primitives.readAll(path)))).toEqual(data);
      yield* Effect.promise(() =>
        Promise.all([
          writer.append(path, Buffer.from("first\n")),
          reader.append(path, Buffer.from("second\n")),
        ]),
      );
      const appended = yield* t3.fileSystem.readFileString(path);
      expect(appended.slice(0, data.length)).toBe(data.toString());
      expect(appended.slice(data.length).trim().split("\n").sort()).toEqual(["first", "second"]);
      yield* Effect.promise(() => writer.write(path, Buffer.from("short\n")));
      expect(yield* t3.fileSystem.readFileString(path)).toBe("short\n");
    }),
  );
});
