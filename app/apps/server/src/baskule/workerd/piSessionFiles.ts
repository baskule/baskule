// @effect-diagnostics globalFetch:off -- the platform owns the cell and its native I/O.
import * as Effect from "effect/Effect";
import * as Scheduler from "effect/Scheduler";
import type { SqlClient } from "effect/sql/SqlClient";
import { makeSpaceFileSystem } from "./fileSystem.ts";
import type { DoSqlStorage } from "./doSqlClient.ts";

export interface PiSessionFiles {
  read(path: string): Promise<Uint8Array | undefined>;
  write(path: string, bytes: Uint8Array, exclusive?: boolean): Promise<void>;
  append(path: string, bytes: Uint8Array): Promise<void>;
}

export const makePiSessionFiles = (
  storage: DoSqlStorage & { transactionSync<T>(write: () => T): T },
  sql: SqlClient,
  baseDir: string,
): PiSessionFiles => {
  const files = makeSpaceFileSystem({
    storage,
    baseDir,
    sandboxRoot: "/sandbox",
    chatsRoot: "/sandbox/space/chats",
    computer: undefined,
  });
  const root = `${baseDir}/userdata/pi`;
  const check = (path: string) => {
    if (!path.startsWith(root + "/") || path.split("/").includes("..")) {
      throw new Error("Pi session path is outside its space");
    }
  };
  const persist = (path: string, write: () => Promise<void>) => {
    check(path);
    return Effect.runPromise(
      sql.withTransaction(
        files.fileSystem
          .makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true })
          .pipe(Effect.andThen(Effect.promise(write))),
      ),
      { scheduler: new Scheduler.MixedScheduler("sync") },
    );
  };
  return {
    async read(path) {
      check(path);
      return files.homeSync.stat(path) ? files.primitives.readAll(path) : undefined;
    },
    write: (path, bytes, exclusive) =>
      persist(path, async () => {
        if (exclusive && files.homeSync.stat(path))
          throw new Error(`Pi session already exists at ${path}`);
        await files.primitives.writeAll(path, bytes);
      }),
    async append(path, bytes) {
      check(path);
      const parent = path.slice(0, path.lastIndexOf("/"));
      // The savepoint keeps the chunk and file size atomic and can join the implicit
      // SQLite transaction. Workerd still holds its output gate until that commit.
      const appended = await Effect.runPromise(
        Effect.scoped(
          sql.reserve.pipe(
            Effect.map(() => {
              if (files.homeSync.stat(parent)?.type !== "Directory") return false;
              storage.transactionSync(() => files.homeSync.append(path, bytes));
              return true;
            }),
          ),
        ),
        { scheduler: new Scheduler.MixedScheduler("sync") },
      );
      if (!appended) await persist(path, async () => files.homeSync.append(path, bytes));
    },
  };
};
