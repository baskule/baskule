import { describe, expect, it, vi } from "vite-plus/test";
import { act, createElement, createContext, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceRootScreen } from "./WorkspaceRootScreen.android";
import {
  initialWorkspaceTabsState,
  workspaceTabsReducer,
  type WorkspaceTabsState,
} from "./workspace-tabs-state";

describe("workspace root navigation", () => {
  it("retains separate queries and positions across tabs, and cancels only the current search", () => {
    let state = initialWorkspaceTabsState();
    state = workspaceTabsReducer(state, { type: "scroll", tab: "threads", offset: 640 });
    state = workspaceTabsReducer(state, { type: "search" });
    state = workspaceTabsReducer(state, { type: "query", query: "keyboard" });
    expect(workspaceTabsReducer(state, { type: "select", tab: "usage" })).toBe(state);
    expect(state.selectedTab).toBe("threads");
    expect(state.tabs.threads.query).toBe("keyboard");
    expect(workspaceTabsReducer(state, { type: "cancel" }).tabs.threads.scrollOffset).toBe(640);
  });
});

const mocks = vi.hoisted(() => ({
  split: false,
  floating: false,
  state: undefined as WorkspaceTabsState | undefined,
  openWorkspaceTab: (_tab: string) => {},
  backListeners: new Set<() => boolean>(),
}));

vi.mock("../../settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidFloatingTabs: () => mocks.floating,
}));
vi.mock("react-native", () => ({
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      mocks.backListeners.add(listener);
      return { remove: () => mocks.backListeners.delete(listener) };
    },
  },
  Keyboard: { dismiss: () => undefined },
  StyleSheet: { absoluteFill: {}, create: <T>(styles: T) => styles },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaInsetsContext: createContext({ top: 0, right: 0, bottom: 24, left: 0 }),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 24, left: 0 }),
}));
vi.mock("../AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    layout: { usesSplitView: mocks.split },
    startNewTask: () => undefined,
  }),
}));
vi.mock("@react-navigation/native", () => ({
  NavigationContext: createContext(null),
  useIsFocused: () => true,
}));
vi.mock("../adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ openWorkspaceTab: mocks.openWorkspaceTab }),
}));
vi.mock("./navigation-tabs", () => ({
  useEnabledNavigationTabs: () => ["threads"],
}));
vi.mock("./WorkspaceTabsContext", () => ({
  WorkspaceTabsContext: createContext(null),
  useWorkspaceTabs: () => ({ state: mocks.state, dispatch: () => undefined }),
  useWorkspaceTabControls: () => ({ dispatch: () => undefined }),
  useWorkspaceTabsSelector: <A>(select: (state: WorkspaceTabsState) => A) =>
    mocks.state ? select(mocks.state) : undefined,
}));
vi.mock("./WorkspaceExtraTab", () => ({
  WorkspaceExtraTab: function UsageProbe() {
    const [tab, setTab] = useState("Limits");
    return createElement("button", { onClick: () => setTab("Usage") }, tab);
  },
}));
vi.mock("../../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../WorkspaceEmptyDetail", () => ({ WorkspaceEmptyDetail: () => null }));
vi.mock("../../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ fabClearance: 64, scale: 1, fabSize: 56 }),
}));
vi.mock("../../home/HomeRouteScreen", () => ({
  HomeRouteScreen: function HomeProbe() {
    const [query, setQuery] = useState("");
    return createElement("input", {
      "aria-label": "Search chats",
      value: query,
      onChange: (event: { target: { value: string } }) => setQuery(event.target.value),
    });
  },
}));
vi.mock("./AndroidWorkspaceNavigation", () => ({
  AndroidWorkspaceNavigation: () => null,
  FloatingWorkspaceTabs: () => null,
}));
vi.mock("./WorkspaceNoTabs", () => ({ WorkspaceNoTabs: () => null }));
vi.mock("../../../components/ui/Pane", () => ({ usePaneRole: () => "screen" }));
vi.mock("./AndroidWorkspaceSidebar.android", () => ({ AndroidWorkspaceSidebar: () => null }));
vi.mock("../../../components/ui/WorkspaceAppBar.android", () => ({
  WorkspaceAppBarScope: ({ children }: { children: ReactNode }) => children,
}));

function setup(split: boolean, floating: boolean, state = initialWorkspaceTabsState()) {
  mocks.split = split;
  mocks.floating = floating;
  mocks.state = state;
  mocks.openWorkspaceTab = () => undefined;
  mocks.backListeners.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

/** Android calls the newest listener first and stops at the first that handles Back. */
function pressBack() {
  return [...mocks.backListeners].reverse().some((listener) => listener());
}

it("leaves Back to the navigator when the chat list is selected", async () => {
  using _actEnvironment = setup(false, false);
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(createElement(WorkspaceRootScreen)));
  expect(pressBack()).toBe(false);
});
