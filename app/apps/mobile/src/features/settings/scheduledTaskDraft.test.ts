import { createDraft } from "./scheduledTaskDraft";
import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerConfig,
  ProviderInstanceId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  changeDraftProject,
  editDraft,
  defaultScheduledTaskProject,
  resolveScheduledTaskSaveTarget,
  scheduledTaskDefaultModel,
  scheduledTaskWorkspaceStrategy,
  DEFAULT_SCHEDULE,
  scheduleDraftForTask,
  scheduleFromDraft,
} from "./scheduledTaskDraft";

describe("scheduleDraftForTask", () => {
  it("keeps a webhook signature on save without sending a secret", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex" as const,
      prefix: "sha256=",
    };
    const saved = scheduleFromDraft(
      scheduleDraftForTask({ schedule: { type: "webhook", signature } }),
    );
    expect(saved).toEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null });
    expect(saved?.type === "webhook" && saved.signature && "secret" in saved.signature).toBe(false);
  });

  it("sends dedupe settings only when the form changes them", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 120,
    };
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, dedupe } });
    expect(scheduleFromDraft(draft)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, replayKey: "{{body.delivery_id}}" })).toMatchObject({
      dedupe: { ...dedupe, replayKey: "{{body.delivery_id}}" },
    });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toStrictEqual({ type: "webhook", signature: null, maxDeliveryAgeMinutes: null, dedupe: {} });
  });

  it("round-trips webhook filters and refuses an invalid one", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.label.name", op: "in", value: ["needs review", "agent:fix"] },
    ] as const;
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, filters } });
    // Untouched rows are left out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(1) })).toMatchObject({
      filters: filters.slice(1),
    });
    expect(
      scheduleFromDraft({ ...draft, filters: [{ id: "f1", path: "", op: "exists", value: "" }] }),
    ).toBeNull();
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it.each([
    ["1.5", 90_000],
    ["2,5", 150_000],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["0,5", ""])("rejects invalid interval minutes: %s", (intervalMinutes) => {
    expect(
      scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
    ).toBeNull();
  });
});

describe("scheduled task model defaults", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project");
  const environmentSelection = {
    instanceId,
    model: "environment-model",
    options: [{ id: "reasoning", value: "high" }],
  };
  const projectSelection = { instanceId, model: "project-model" };
  const config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { driver: "pi", enabled: true } },
      defaultModelSelection: environmentSelection,
    },
    providers: [
      {
        instanceId,
        driver: "pi",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "first-model", name: "First", isCustom: false, capabilities: null },
          {
            slug: "catalog-default",
            name: "Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          { slug: "environment-model", name: "Environment", isCustom: false, capabilities: null },
          { slug: "project-model", name: "Project", isCustom: false, capabilities: null },
        ],
      },
    ],
  } as unknown as ServerConfig;
  const resolve = scheduledTaskDefaultModel;
  it("prefers the project's configured model", () => {
    expect(resolve(config, { id: projectId, defaultModelSelection: projectSelection })).toEqual(
      projectSelection,
    );
    expect(
      resolve(
        {
          ...config,
          settings: {
            ...config.settings,
            projectSettingsOverrides: {
              [projectId]: { defaultModelSelection: projectSelection },
            },
          },
        },
        { id: projectId },
      ),
    ).toEqual(projectSelection);
  });
});

describe("scheduled task worktree base", () => {
  const rootTask = {
    id: ScheduledTaskId.make("task"),
    title: "Review issues",
    prompt: "Review open issues",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project"),
    threadId: null,
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "mobile",
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  } satisfies ScheduledTask;

  it("clears the old project's base branch and checkout when the project changes", () => {
    const other = ProjectId.make("other");
    const worktree = editDraft({
      ...rootTask,
      workspaceStrategy: { type: "worktree", baseRef: "release", startFromOrigin: false },
    });
    expect(changeDraftProject(worktree, rootTask.projectId)).toBe(worktree);
    expect(changeDraftProject(worktree, other)).toMatchObject({
      projectId: other,
      workspace: "worktree",
      baseRef: "",
      startFromOrigin: false,
    });
    const checkout = editDraft({
      ...rootTask,
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/work/project-a" },
    });
    const movedCheckout = changeDraftProject(checkout, other);
    expect(movedCheckout).toMatchObject({ workspace: "existing_worktree", checkoutPath: "" });
    expect(changeDraftProject(movedCheckout, rootTask.projectId).checkoutPath).toBe(
      "/work/project-a",
    );
    const bound = editDraft({
      ...rootTask,
      threadId: ThreadId.make("thread-bound"),
      threadMode: "continue",
    });
    const moved = changeDraftProject(bound, other);
    expect(moved.threadId).toBeNull();
    expect(changeDraftProject(moved, rootTask.projectId).threadId).toBe("thread-bound");
  });
});

// Baskule hides project, model and checkout controls; these run with those flags off.
describe("Baskule scheduled task project", () => {
  const instanceId = ProviderInstanceId.make("pi");
  const spaceModel = { instanceId, model: "space-model" };
  const scratchModel = { instanceId, model: "scratch-model" };
  const pinned = {
    id: ProjectId.make("pinned"),
    workspaceRoot: "/work/pinned",
    pinnedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
  const scratch = { id: ProjectId.make("scratch"), workspaceRoot: "/scratch", archivedAt: null };
  const defaultModel = (project: { id: ProjectId }) =>
    project.id === scratch.id ? scratchModel : spaceModel;

  it("starts new tasks in the space's chat project, never another pinned project", () => {
    expect(
      defaultScheduledTaskProject([pinned, scratch], { scratchWorkspaceRoot: "/scratch" }),
    ).toBe(scratch);
    expect(defaultScheduledTaskProject([pinned], { scratchWorkspaceRoot: "/scratch" })).toBeNull();
  });

  it("opens the chat project of a fresh space on save, with its default model", async () => {
    const draft = createDraft(null, spaceModel);
    const opened: string[] = [];
    const target = await resolveScheduledTaskSaveTarget({
      draft,
      projects: [pinned],
      openScratchProject: async () => {
        opened.push("scratch");
        return scratch;
      },
      defaultModel,
    });
    expect(target).toEqual({ _tag: "ready", projectId: scratch.id, modelSelection: scratchModel });
    expect(opened).toEqual(["scratch"]);
  });

  it("reuses the chat project already in the draft without opening it again", async () => {
    const target = await resolveScheduledTaskSaveTarget({
      draft: createDraft(scratch.id, null),
      projects: [pinned, scratch],
      openScratchProject: () => Promise.reject(new Error("must not open")),
      defaultModel,
    });
    expect(target).toEqual({ _tag: "ready", projectId: scratch.id, modelSelection: scratchModel });
  });

  it("keeps an edited task's project and explicit model, and moves it only once the project is gone", async () => {
    const draft = {
      projectId: pinned.id,
      modelSelection: spaceModel,
      modelSelectionIsExplicit: true,
    };
    const openScratchProject = async () => scratch;
    await expect(
      resolveScheduledTaskSaveTarget({
        draft,
        projects: [pinned],
        openScratchProject,
        defaultModel,
      }),
    ).resolves.toEqual({ _tag: "ready", projectId: pinned.id, modelSelection: spaceModel });
    await expect(
      resolveScheduledTaskSaveTarget({ draft, projects: [], openScratchProject, defaultModel }),
    ).resolves.toEqual({ _tag: "ready", projectId: scratch.id, modelSelection: spaceModel });
  });

  it("reports a space that cannot open its chat project or has no model yet", async () => {
    await expect(
      resolveScheduledTaskSaveTarget({
        draft: createDraft(null, spaceModel),
        projects: [],
        openScratchProject: async () => null,
        defaultModel,
      }),
    ).resolves.toEqual({ _tag: "space-not-ready" });
    await expect(
      resolveScheduledTaskSaveTarget({
        draft: createDraft(null, null),
        projects: [],
        openScratchProject: async () => scratch,
        defaultModel: () => null,
      }),
    ).resolves.toEqual({ _tag: "space-not-ready" });
  });

  it("runs every task in the project root, including older worktree tasks", () => {
    for (const workspace of ["worktree", "existing_worktree", "root"] as const) {
      expect(
        scheduledTaskWorkspaceStrategy({
          workspace,
          checkoutPath: "",
          baseRef: "main",
          startFromOrigin: true,
        }),
      ).toEqual({ type: "root" });
    }
  });
});
