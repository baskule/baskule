import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";

import { ensureLocalApi } from "../localApi";
import {
  getDesktopUpdateActionError,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateInstallConfirmationMessage,
  installDesktopUpdate,
} from "./desktopUpdate.logic";
import { showDesktopUpdateDownloadedToast } from "./desktopUpdate.toast";
import { stackedThreadToast, toastManager } from "./ui/toast";

export type ReportLocalUpdateError = (title: string, description: string) => void;

const toastUpdateError: ReportLocalUpdateError = (title, description) => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

export async function checkLocalUpdate(
  bridge: DesktopBridge,
  { reportError = toastUpdateError }: { readonly reportError?: ReportLocalUpdateError } = {},
): Promise<boolean> {
  try {
    const result = await bridge.checkForUpdate();
    if (!result.checked) {
      const m = await getMessages();
      reportError(
        m(msg("Could not check for updates")),
        result.state.message ?? m(msg("Automatic updates are not available in this build.")),
      );
    }
    return result.checked;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not check for updates")),
      thrownErrorMessage(error, m) ?? m(msg("Update check failed.")),
    );
    return false;
  }
}

/** Resolves to the downloaded version. `reportRefused` also reports a download that never started. */
export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  {
    notifyDownloaded,
    reportError = toastUpdateError,
    reportRefused = false,
  }: {
    readonly notifyDownloaded: boolean;
    readonly reportError?: ReportLocalUpdateError;
    readonly reportRefused?: boolean;
  },
): Promise<string | null> {
  try {
    const result = await bridge.downloadUpdate();
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state, await getMessages());
    }
    if (!result.accepted && reportRefused) {
      const m = await getMessages();
      reportError(
        m(msg("Could not download update")),
        m(msg("The download did not start. Try again.")),
      );
    }
    const actionError = getDesktopUpdateActionError(result);
    if (actionError) {
      reportError((await getMessages())(msg("Could not download update")), actionError);
    }
    return result.completed ? getDesktopUpdateDownloadedVersion(result.state) : null;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return null;
  }
}

/** `reportRefused` also reports an install the desktop refused without an error of its own. */
export async function installLocalUpdate(
  bridge: DesktopBridge,
  expectedVersion: string,
  {
    reportError = toastUpdateError,
    reportRefused = false,
  }: { readonly reportError?: ReportLocalUpdateError; readonly reportRefused?: boolean } = {},
): Promise<boolean> {
  try {
    const result = await installDesktopUpdate(bridge, expectedVersion);
    if (result.completed && result.accepted) return true;
    const m = await getMessages();
    const actionError =
      getDesktopUpdateActionError(result, expectedVersion, m) ??
      (!result.accepted && reportRefused
        ? m(msg("The update is not ready to install yet. Try again."))
        : null);
    if (actionError) {
      reportError(m(msg("Could not install update")), actionError);
      return false;
    }
    return result.accepted;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not install update")),
      thrownErrorMessage(error, m) ?? m(msg("Install failed.")),
    );
    return false;
  }
}

export async function confirmAndInstallLocalUpdate(
  bridge: DesktopBridge,
  state: DesktopUpdateState,
) {
  const version = state.downloadedVersion;
  if (!version) return;
  const m = await getMessages();
  try {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      getDesktopUpdateInstallConfirmationMessage(state, m),
      { initialFocus: "confirm" },
    );
    if (!confirmed) return;
  } catch (error) {
    toastUpdateError(
      m(msg("Could not confirm update")),
      thrownErrorMessage(error, m) ?? m(msg("Update confirmation failed.")),
    );
    return;
  }
  await installLocalUpdate(bridge, version);
}
