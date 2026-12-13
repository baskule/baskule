import { useComposerDraftStore } from "../composerDraftStore";
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";

import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";

const loadThreadRouteView = () =>
  import("../components/ThreadRouteView").then(({ ThreadRouteView }) => ({
    default: ThreadRouteView,
  }));
const ThreadRouteView = lazy(loadThreadRouteView);

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const draftEnvironmentId = useComposerDraftStore((store) =>
    shownTarget?.kind === "draft"
      ? store.getDraftSession(shownTarget.draftId)?.environmentId
      : undefined,
  );
  const environmentId =
    shownTarget?.kind === "server" ? shownTarget.threadRef.environmentId : draftEnvironmentId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts fetching the conversation bundle after the chat layout paints
  useEffect(() => {
    let nextFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      nextFrame = requestAnimationFrame(() => {
        void loadThreadRouteView().catch(() => undefined);
      });
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(nextFrame);
    };
  }, []);

  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget ? (
        <Suspense fallback={<SidebarInset className="h-dvh" />}>
          <ThreadRouteView target={shownTarget} background={modalOpen} />
        </Suspense>
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator environmentId={environmentId} hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location, params }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    if (resolveThreadRouteTarget(params)) void loadThreadRouteView().catch(() => undefined);
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
