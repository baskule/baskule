import { type ChatAttachment, type OrchestrationV2ProviderThread } from "@t3tools/contracts";
import { BASKULE_PI_JOB_MESSAGE_PREFIX } from "@t3tools/contracts/baskule";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { baskulePiRefusal } from "./baskuleFailures.ts";
import { makePiMcpApps, PiMcpAppFetch } from "./mcpApps.ts";
import { piRecordField, piRecordString } from "./rpc.ts";

const isBackgroundShell = (toolName: string) => toolName === "background_bash";

const isJobWake = (message: ProviderAdapterV2TurnInput["message"]) =>
  message.createdBy === "agent" &&
  message.creationSource === "server" &&
  message.messageId.startsWith(BASKULE_PI_JOB_MESSAGE_PREFIX);

function startedJob(
  thread: OrchestrationV2ProviderThread,
  toolCallId: string,
  args: unknown,
  result: unknown,
): Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks"> | undefined {
  const details = piRecordField(result, "details");
  const id = piRecordString(details, "id");
  if (!id || piRecordString(details, "status") !== "running") return;
  const taskId = BASKULE_PI_JOB_MESSAGE_PREFIX + id;
  const tasks = thread.pendingBackgroundTasks ?? [];
  if (tasks.some((task) => task.taskId === taskId)) return;
  const command = piRecordString(args, "command")?.trim();
  return {
    pendingBackgroundTasks: [
      ...tasks,
      {
        taskId,
        kind: "command",
        nativeItemId: toolCallId,
        ...(command && { command, description: command }),
      },
    ],
  };
}

function completedJob(
  thread: OrchestrationV2ProviderThread,
  message: ProviderAdapterV2TurnInput["message"],
) {
  if (isJobWake(message)) {
    return {
      pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).filter(
        (task) => task.taskId !== message.messageId,
      ),
    };
  }
}

export const makeBaskuleHooks = Effect.fn("Pi.makeBaskuleHooks")(function* (
  host: ProviderHost["Service"],
) {
  const fetchApp = Option.getOrUndefined(yield* Effect.serviceOption(PiMcpAppFetch));
  if (!fetchApp) return;
  const apps = makePiMcpApps(fetchApp, host.snapshotMcpApp);

  const stageAttachments = Effect.fn("Pi.stageAttachments")(function* (input: {
    text: string;
    attachments: ReadonlyArray<ChatAttachment>;
    cwd: string;
    fileSystem: FileSystem.FileSystem;
  }) {
    const { text, attachments, cwd, fileSystem } = input;
    const inlineAttachmentIds = new Set<string>();
    const computerPaths = new Map<string, string>();
    for (const attachment of attachments) {
      const path = host.resolveAttachmentPath(attachment);
      if (path === null) continue;
      if (attachment.mimeType.startsWith("image/")) {
        inlineAttachmentIds.add(attachment.id);
        continue;
      }
      const name = attachment.name.replaceAll(/[/\\\0]/g, "_").replace(/^\.+/, "_") || "attachment";
      const destination = `${cwd.replace(/\/+$/, "")}/uploads/${encodeURIComponent(attachment.id).replaceAll(".", "%2E")}/${name}`;
      const staged = yield* fileSystem.readFile(path).pipe(
        Effect.flatMap((bytes) => fileSystem.writeFile(destination, bytes)),
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Could not put a Pi attachment on the computer", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (staged) computerPaths.set(attachment.id, destination);
    }
    return yield* providerMessageTextWithAttachmentPaths({
      text,
      attachments,
      inlineAttachmentIds,
      resolveAttachmentPath: (attachment) => computerPaths.get(attachment.id) ?? null,
    });
  });

  return {
    apps,
    stageAttachments,
    isBackgroundShell,
    startedJob,
    completedJob,
    isJobWake,
    refusal: baskulePiRefusal,
  };
});
