/* oxlint-disable t3code/no-manual-effect-runtime-in-tests -- each SpaceCell owns a ManagedRuntime in one shared isolate; isolation is only provable across two of them. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ChatAttachmentId, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as NetAddress from "effect/net/NetAddress";
import * as Path from "effect/Path";
import { expect, it, vi } from "vite-plus/test";

import { createPendingAttachmentId, planAttachmentClaim } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { claimPendingAttachments } from "../../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as WorkspaceLeases from "../../workspace/workspaceLease.ts";
import { makeSpaceFileSystem } from "./fileSystem.ts";
import { makeFakeDoStorage } from "./testing/fakeDoStorage.ts";

it("keeps attachments, MCP credentials and overlapping workspace leases inside each space", async () => {
  let now = 0;
  const attachmentsDir = "/baskule/userdata/attachments";
  const makeSpace = (id: string) => {
    const storage = makeFakeDoStorage();
    const files = makeSpaceFileSystem({
      storage,
      baseDir: "/baskule",
      sandboxRoot: "/sandbox",
      chatsRoot: "/sandbox/space/chats",
      computer: undefined,
    });
    const registry = Layer.effect(
      McpSessionRegistry.McpSessionRegistry,
      McpSessionRegistry.__testing.make({ now: () => now, livenessWindowMs: 100 }),
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(
        Layer.succeed(HttpServer.HttpServer, {
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 80),
          serve: () => Effect.void,
        }),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make(id)),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    );
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        registry,
        WorkspaceLeases.layer,
        Path.layer,
        Layer.succeed(FileSystem.FileSystem, files.fileSystem),
        Layer.mock(ServerConfig.ServerConfig)({
          attachmentsDir,
          attachmentFs: files.attachmentFs,
        } as never),
        Layer.succeed(DocumentText.DocumentText, { ensure: () => Effect.undefined }),
      ),
    );
    return { runtime, files, storage };
  };

  const a = makeSpace("space-a");
  const b = makeSpace("space-b");
  const release = Deferred.makeUnsafe<void>();
  const entered = Deferred.makeUnsafe<void>();
  const threadId = ThreadId.make("same-thread-id");
  const cwd = "/sandbox/space/chats";
  const hold = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
  try {
    const [registryA, registryB] = await Promise.all([
      a.runtime.runPromise(McpSessionRegistry.McpSessionRegistry),
      b.runtime.runPromise(McpSessionRegistry.McpSessionRegistry),
    ]);
    const issue = (registry: McpSessionRegistry.McpSessionRegistryShape) =>
      Effect.runPromise(
        registry.issue({
          threadId,
          providerInstanceId: ProviderInstanceId.make("pi"),
          capabilities: new Set(),
        }),
      ).then(({ config }) => config.authorizationHeader.replace(/^Bearer\s+/, ""));
    const [tokenA, tokenB] = await Promise.all([issue(registryA), issue(registryB)]);
    expect(await Effect.runPromise(registryB.resolve(tokenA))).toBeUndefined();
    expect(await Effect.runPromise(registryA.resolve(tokenB))).toBeUndefined();
    now = 75;
    await Effect.runPromise(registryA.touch(threadId));
    now = 125;
    expect(await Effect.runPromise(registryA.resolve(tokenA))).toBeDefined();
    expect(await Effect.runPromise(registryB.resolve(tokenB))).toBeUndefined();

    const attachmentId = createPendingAttachmentId("txt");
    await a.runtime.runPromise(
      a.files.fileSystem.makeDirectory(attachmentsDir, { recursive: true }),
    );
    await a.runtime.runPromise(
      a.files.fileSystem.writeFileString(`${attachmentsDir}/${attachmentId}.txt`, "private"),
    );
    const claim = claimPendingAttachments({
      threadId,
      attachments: [
        {
          type: "file",
          id: ChatAttachmentId.make(attachmentId),
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 7,
        },
      ],
    });
    expect((await b.runtime.runPromise(Effect.flip(claim)))._tag).toBe("AttachmentClaimError");
    const { claimedPaths } = await a.runtime.runPromise(claim);
    expect(
      await Promise.all(
        claimedPaths.map((path) => a.runtime.runPromise(a.files.fileSystem.readFileString(path))),
      ),
    ).toEqual(["private"]);

    const restoring = a.runtime.runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* WorkspaceLeases.withCheckpointRestoreReservation(
          a.files.fileSystem,
          path,
          cwd,
          WorkspaceLeases.withWorkspaceLease(cwd, hold),
        );
      }),
    );
    await Effect.runPromise(Deferred.await(entered));
    const startTurn = (files: typeof a.files) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        return yield* WorkspaceLeases.withTurnStartReservation(
          files.fileSystem,
          path,
          cwd,
          WorkspaceLeases.withWorkspaceLease(cwd, Effect.succeed("started")),
        );
      });
    let startedInA = false;
    const startingInA = a.runtime.runPromise(startTurn(a.files)).then(() => {
      startedInA = true;
    });
    expect(await b.runtime.runPromise(startTurn(b.files).pipe(Effect.timeout("2 seconds")))).toBe(
      "started",
    );
    expect(startedInA).toBe(false);
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Promise.all([restoring, startingInA]);
    expect(startedInA).toBe(true);

    await b.runtime.dispose();
    await Effect.runPromise(registryA.touch(threadId));
    now = 200;
    expect(await Effect.runPromise(registryA.resolve(tokenA))).toBeDefined();
  } finally {
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Promise.all([a.runtime.dispose(), b.runtime.dispose()]);
    a.storage.db.close();
    b.storage.db.close();
  }
});

it("fails when hosted attachment lookup lacks its space filesystem", () => {
  vi.stubGlobal("BASKULE_WORKERD", true);
  try {
    expect(() =>
      planAttachmentClaim({
        attachmentsDir: "/baskule/userdata/attachments",
        threadId: "thread-a",
        attachmentId: createPendingAttachmentId("txt"),
      }),
    ).toThrow("SpaceCell requires an injected attachment filesystem");
  } finally {
    vi.unstubAllGlobals();
  }
});
