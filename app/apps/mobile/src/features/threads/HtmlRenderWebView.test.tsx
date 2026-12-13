import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  openedLinks: [] as string[],
  openWindow: null as ((event: { nativeEvent: { targetUrl: string } }) => void) | null,
  message: null as ((event: { nativeEvent: { data: string } }) => void) | null,
  scrollEnabled: undefined as boolean | undefined,
  preview: null as unknown,
}));

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: Children) => <div>{children}</div>,
  Pressable: ({ children }: Children) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: {
    onOpenWindow: typeof harness.openWindow;
    onMessage: typeof harness.message;
    scrollEnabled: boolean;
  }) => {
    harness.openWindow = props.onOpenWindow;
    harness.message = props.onMessage;
    harness.scrollEnabled = props.scrollEnabled;
    return null;
  },
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: ({ source }: { source: unknown }) => {
    harness.preview = source;
    return null;
  },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../../lib/htmlRenderTheme", () => ({
  mobileHtmlRenderTheme: () => ({ variables: {} }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({}),
}));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: () => ({ _tag: "Initial" }),
  useRefreshAssetUrl: () => async () => null,
}));
vi.mock("../../lib/useLocalHtmlDocument", () => ({
  useLocalHtmlDocument: (uri: string) => ({ document: uri, failed: false }),
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: async (url: string) => {
    harness.openedLinks.push(url);
    return true;
  },
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));

import { HtmlRenderWebView } from "./HtmlRenderWebView";

it("opens a render's external link in the system browser", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(<HtmlRenderWebView uri="https://assets.test/render.html" title="Links" nested />),
  );

  const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
  await act(async () => harness.openWindow?.({ nativeEvent: { targetUrl: issueUrl } }));

  expect(harness.openedLinks).toEqual([issueUrl]);
  await act(async () => root.unmount());
});

it("previews a tapped image and scrolls a nested page that overflows", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(<HtmlRenderWebView uri="https://assets.test/render.html" title="Page" nested />),
  );
  const post = (message: unknown) =>
    act(async () => harness.message?.({ nativeEvent: { data: JSON.stringify(message) } }));

  expect(harness.scrollEnabled).toBe(false);
  await post({ type: "t3-html-render-overflow", x: false, y: true });
  expect(harness.scrollEnabled).toBe(true);

  const src = "data:image/png;base64,AAAA";
  await post({
    jsonrpc: "2.0",
    method: "t3/notifications/open-image",
    params: { src, name: "Chart" },
  });
  expect(harness.preview).toMatchObject({ kind: "image", uri: src, name: "Chart" });
  await act(async () => root.unmount());
});
