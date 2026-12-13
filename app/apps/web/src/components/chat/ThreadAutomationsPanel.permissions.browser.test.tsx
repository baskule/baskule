import { EnvironmentId, ThreadId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  userId: "alice",
  userRole: "member",
  spaceRole: "member",
  taskEnabled: true,
  toggle: vi.fn(),
  run: vi.fn(),
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ ...task, enabled: state.taskEnabled }] },
    error: null,
  })) as never,
}));

vi.mock("../../baskule/session", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useBaskuleMe: () => ({ user: { id: state.userId, role: state.userRole } }),
}));
vi.mock("../../baskule/spaces", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useSpaceForEnvironment: () => ({ role: state.spaceRole }),
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  author: { id: "alice", name: "Alice" },
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup() {
  state.allowed = true;
  state.userId = "alice";
  state.userRole = "member";
  state.spaceRole = "member";
  state.taskEnabled = true;
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return { renderPanel, byLabel, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}
it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  await act(async () => byLabel("Run Daily review now").click());
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("lets the author pause and resume their own task", async () => {
  await using fixture = await setup();
  await fixture.renderPanel();
  await act(async () => fixture.byLabel("Pause Daily review").click());
  state.taskEnabled = false;
  await fixture.renderPanel();
  await act(async () => fixture.byLabel("Resume Daily review").click());
  expect(state.toggle.mock.calls.map(([request]) => request.input.enabled)).toEqual([false, true]);
});

it("omits edit and run controls for a different task author", async () => {
  await using fixture = await setup();
  state.userId = "bob";
  await fixture.renderPanel();
  expect(fixture.byLabel("Edit Daily review")).toBeNull();
  expect(fixture.byLabel("Run Daily review now")).toBeNull();
  await act(async () => fixture.byLabel("Pause Daily review").click());
  expect(state.toggle).not.toHaveBeenCalled();
});

it.each([
  { role: "space owner", userRole: "member", spaceRole: "owner" },
  { role: "admin", userRole: "admin", spaceRole: "member" },
])("lets a $role pause another member's task but not resume it", async (viewer) => {
  await using fixture = await setup();
  state.userId = "bob";
  state.userRole = viewer.userRole;
  state.spaceRole = viewer.spaceRole;
  await fixture.renderPanel();
  expect(fixture.byLabel("Edit Daily review")).toBeNull();
  await act(async () => fixture.byLabel("Pause Daily review").click());
  expect(state.toggle).toHaveBeenCalledOnce();

  state.taskEnabled = false;
  state.toggle.mockClear();
  await fixture.renderPanel();
  await act(async () => fixture.byLabel("Resume Daily review").click());
  expect(state.toggle).not.toHaveBeenCalled();
});
