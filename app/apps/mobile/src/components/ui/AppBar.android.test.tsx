import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  Keyboard: { dismiss: () => {} },
  BackHandler: { addEventListener: () => ({ remove: () => {} }) },
}));
// Sheet and inline-search bars can render outside a navigator.
vi.mock("@react-navigation/native", async () => {
  const { createContext } = await import("react");
  return { NavigationContext: createContext(undefined) };
});
vi.mock("./AndroidScreenHeader.android", () => ({
  AndroidScreenHeader: (props: { readonly title: string }) => <h1>{props.title}</h1>,
}));
vi.mock("./WorkspaceAppBar.android", () => ({
  useHasWorkspaceAppBar: () => false,
  WorkspaceAppBar: () => null,
}));
vi.mock("./AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: (props: {
    readonly children?: ReactNode | ((open: () => void) => ReactNode);
  }) => (typeof props.children === "function" ? props.children(() => {}) : props.children),
}));
vi.mock("./ScreenHeaderButton.android", () => ({
  ScreenHeaderButton: (props: {
    readonly accessibilityLabel: string;
    readonly disabled?: boolean;
  }) => <button aria-label={props.accessibilityLabel} disabled={props.disabled} />,
}));
vi.mock("./SearchField", () => ({ SearchField: () => null }));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
vi.mock("./useToolbarLayout", () => ({
  useToolbarLayout: () => ({ height: 48, paddingTop: 0, paddingBottom: 0 }),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../features/layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { AppBar } from "./AppBar.android";
import { BottomSheetContext } from "./BottomSheetContext";

const roots: Root[] = [];

function render(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("renders a sheet bar without search outside a navigation container", () => {
  const container = render(<AppBar sheet title="Arrange threads" />);

  expect(container.textContent).toBe("Arrange threads");
});

it("keeps the refresh button while searching in a bottom sheet", () => {
  const container = render(
    <BottomSheetContext value>
      <AppBar
        sheet
        title="Branches"
        search={{ mode: "inline", placeholder: "Search", value: "", onChangeText: () => {} }}
        refresh={{ accessibilityLabel: "Refresh branches", disabled: true, onPress: () => {} }}
      />
    </BottomSheetContext>,
  );

  const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh branches"]');
  expect(refresh?.disabled).toBe(true);
});
