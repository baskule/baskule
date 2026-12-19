import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type { DesktopBridge } from "@t3tools/contracts";
import { msg, useMessages, type M } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import {
  checkLocalUpdate,
  downloadLocalUpdate,
  installLocalUpdate,
  type ReportLocalUpdateError,
} from "../desktopUpdate.actions";
import {
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseHistoryUrl,
  type RequiredUpdateView,
  resolveRequiredUpdateView,
} from "../desktopUpdate.logic";
import { openDesktopUpdateReleaseNotes } from "../desktopUpdate.toast";
import { Alert, AlertDescription } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

function installationName(bridge: DesktopBridge | undefined, m: M): string {
  const origin = bridge?.getBaskuleServer?.();
  if (!origin) return m(msg("This installation"));
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function viewDetail(view: RequiredUpdateView, requiredVersion: string, m: M): string | null {
  switch (view.kind) {
    case "managed":
      return m(
        msg`${{ policy: view.detail }} Ask your administrator to update Baskule to ${{ version: requiredVersion }}.`,
      );
    case "manual":
      return m(
        msg`${{
          reason: view.detail ?? m(msg("Automatic updates are not available in this build.")),
        }} Download Baskule ${{ version: requiredVersion }} or newer from the releases page.`,
      );
    case "checking":
      return m(msg("Looking for a compatible update…"));
    case "retry":
      return view.error === null
        ? m(msg("No compatible update has been found yet. Check again or use the releases page."))
        : null;
    case "downloading":
    case "update":
      return null;
  }
}

interface UpdateAttempt {
  readonly id: number;
  readonly phase: "working" | "restarting" | "failed" | "done";
  readonly error: string | null;
}

/** Blocks the app while it is older than its installation allows, and updates it in one step. */
export function RequiredUpdateDialog() {
  const m = useMessages();
  const state = useDesktopUpdateState();
  // The desktop updates this machine, whose policy the primary environment reports.
  const view = resolveRequiredUpdateView(state, managedUpdatesDenial(usePrimaryManagedPolicy(), m));
  const [attempt, setAttempt] = useState<UpdateAttempt | null>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const [seenState, setSeenState] = useState(state);
  if (seenState !== state) {
    setSeenState(state);
    // The installer can fail before or after the install call returns; the failure wins either way.
    if (
      (attempt?.phase === "working" || attempt?.phase === "restarting") &&
      state?.errorContext === "install"
    ) {
      setAttempt({ ...attempt, phase: "failed" });
    }
  }
  const pending =
    attempt?.phase === "working" || attempt?.phase === "restarting" ? attempt.phase : null;

  if (view === null || state?.requiredVersion == null) return null;
  const requiredVersion = state.requiredVersion;
  const bridge = window.desktopBridge;
  const error = attempt?.error ?? ("error" in view ? view.error : null);
  const detail = viewDetail(view, requiredVersion, m);

  const runAction = async () => {
    if (!bridge || pending !== null) return;
    const id = (attempt?.id ?? 0) + 1;
    setAttempt({ id, phase: "working", error: null });
    // Replies from an earlier attempt must not touch this one.
    const reportError: ReportLocalUpdateError = (title, description) =>
      setAttempt((latest) =>
        latest?.id === id ? { ...latest, error: `${title}: ${description}` } : latest,
      );
    const finish = (phase: UpdateAttempt["phase"]) =>
      setAttempt((latest) =>
        latest?.id === id && (latest.phase === "working" || latest.phase === "restarting")
          ? { ...latest, phase }
          : latest,
      );
    if (view.kind === "retry") {
      await checkLocalUpdate(bridge, { reportError });
    } else if (view.kind === "update") {
      const version =
        view.action === "install"
          ? getDesktopUpdateDownloadedVersion(state)
          : await downloadLocalUpdate(bridge, {
              notifyDownloaded: false,
              reportError,
              reportRefused: true,
            });
      if (version !== null) {
        // An install that starts quits the app, so its call only returns to report a failure.
        finish("restarting");
        if (await installLocalUpdate(bridge, version, { reportError, reportRefused: true })) return;
      }
    }
    finish("done");
  };
  const openReleases = () =>
    void openDesktopUpdateReleaseNotes(bridge, getDesktopUpdateReleaseHistoryUrl());
  const run = pending === null ? () => void runAction() : null;

  const primary =
    pending === "restarting"
      ? { label: m(msg("Restarting…")), busy: true, run: null }
      : view.kind === "update"
        ? { label: m(msg("Update and restart")), busy: pending !== null, run }
        : view.kind === "downloading"
          ? {
              label:
                view.percent === null
                  ? m(msg("Downloading update…"))
                  : m(msg`Downloading update (${{ percent: Math.floor(view.percent) }}%)`),
              busy: true,
              run: null,
            }
          : view.kind === "checking"
            ? { label: m(msg("Checking for updates…")), busy: true, run: null }
            : view.kind === "retry"
              ? { label: m(msg("Check again")), busy: pending !== null, run }
              : view.kind === "manual"
                ? {
                    label: m(msg("Open releases page")),
                    busy: false,
                    run: openReleases,
                  }
                : null;

  return (
    <AlertDialog open>
      <AlertDialogPopup className="sm:max-w-xl" initialFocus={primaryRef}>
        <AlertDialogHeader>
          <AlertDialogTitle>{m(msg("Update required"))}</AlertDialogTitle>
          <AlertDialogDescription>
            {m(
              msg`${{ installation: installationName(bridge, m) }} requires Baskule ${{ requiredVersion }} or newer. This app is version ${{ currentVersion: state.currentVersion }}.`,
            )}
          </AlertDialogDescription>
          {detail === null ? null : <p className="text-muted-foreground text-sm">{detail}</p>}
          {error === null ? null : (
            <Alert variant="error">
              <CircleAlertIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          {bridge?.connectBaskuleServer ? (
            <Button
              className="sm:mr-auto"
              variant="ghost"
              onClick={() => window.location.assign("/login?server=1")}
            >
              {m(msg("Connect to another server"))}
            </Button>
          ) : null}
          {view.kind === "retry" ? (
            <Button variant="outline" onClick={openReleases}>
              {m(msg("Open releases page"))}
            </Button>
          ) : null}
          {primary === null ? null : (
            // aria-disabled keeps focus on the button while its label follows the update.
            <Button
              ref={primaryRef}
              aria-disabled={primary.run === null || undefined}
              onClick={() => primary.run?.()}
            >
              {primary.busy ? <Spinner aria-hidden /> : null}
              {primary.label}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
