import { getDesktopUpdateReleaseHistoryUrl } from "./desktopUpdate.logic";
import { getDesktopUpdateReleaseUrl } from "./desktopUpdate.logic";
import { canCheckForUpdate } from "./desktopUpdate.logic";
import { describe, expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts";

import {
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateActionError,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
  resolveRequiredUpdateView,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  requiredVersion: null,
};

describe("desktop update button state", () => {
  it("explains a restart refused because the downloaded version changed", () => {
    const result = {
      accepted: false,
      completed: false,
      state: { ...baseState, status: "downloaded" as const, downloadedVersion: "1.2.0" },
    };
    expect(getDesktopUpdateActionError(result, "1.1.0")).toContain("1.2.0");
    expect(getDesktopUpdateActionError(result, "1.2.0")).toBeNull();
    expect(getDesktopUpdateActionError(result)).toBeNull();
  });

  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("shows the download failure after returning to available", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toBe("Download failed for 1.1.0. Click to retry.");
    expect(getDesktopUpdateButtonTooltip({ ...state, notAppliedVersion: "1.1.0" })).toBe(
      "Update 1.1.0 did not apply. Click to retry.",
    );
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });

  it("hides the install action while checking for a newer release", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "checking",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      downloadPercent: 100,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("none");
  });
});

describe("desktop update UI helpers", () => {
  it.each(["owner/repo/extra", "owner#notes/repo", "owner/repo?tab=notes"])(
    "falls back to upstream for an invalid configured repository: %s",
    (repository) => {
      expect(getDesktopUpdateReleaseHistoryUrl(repository)).toBe(
        "https://github.com/baskule/baskule/releases",
      );
      expect(getDesktopUpdateReleaseUrl("1.2.3", repository)).toBe(
        "https://github.com/baskule/baskule/releases/tag/v1.2.3",
      );
    },
  );
});

describe("canCheckForUpdate", () => {
  it("returns true once an update has been downloaded so newer releases can be found", () => {
    expect(
      canCheckForUpdate({
        ...baseState,
        status: "downloaded",
        availableVersion: "1.1.0",
        downloadedVersion: "1.1.0",
      }),
    ).toBe(true);
  });
});

describe("getDesktopUpdateActionError", () => {
  it("shows the install failure after the desktop returns to downloaded", () => {
    // reduceDesktopUpdateStateOnInstallFailure: a refused macOS install prompt lands here.
    const state: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      message: "Desktop updater install operation reported an error.",
      errorContext: "install",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("install");
    expect(getDesktopUpdateButtonTooltip(state)).toBe("Install failed for 1.1.0. Click to retry.");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const install = installDesktopUpdate({
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      installUpdate: async () => {
        // A retry's pre-install check can restore the previous failure before the restart starts.
        emit(failed);
        return { accepted: true, completed: false, state: downloaded };
      },
    });
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  const required = "You must update Baskule to 1.1.0 or newer to use this installation.";
  it.each([
    ["an accepted install that is restarting", { status: "downloaded", message: required }, null],
    ["a failed install", { errorContext: "install", message: "spawn EACCES" }, "spawn EACCES"],
    [
      "a failed download",
      { status: "available", errorContext: "download", message: "timeout" },
      "timeout",
    ],
  ] as const)("reports %s", (_name, overrides, expected) => {
    expect(
      getDesktopUpdateActionError({
        accepted: true,
        completed: false,
        state: { ...baseState, ...overrides },
      }),
    ).toBe(expected);
  });
});

describe("resolveRequiredUpdateView", () => {
  const required = { ...baseState, requiredVersion: "1.1.0" };
  it.each([
    ["no requirement", baseState, undefined, null],
    [
      "a managed machine",
      required,
      "Acme manages T3 Code updates.",
      { kind: "managed", detail: "Acme manages T3 Code updates." },
    ],
    [
      "an updater that is off",
      { ...required, enabled: false, status: "disabled", message: "Use the AppImage." },
      undefined,
      { kind: "manual", detail: "Use the AppImage." },
    ],
    [
      "an updater a managed policy turns off",
      {
        ...required,
        enabled: false,
        status: "disabled",
        message: "Acme manages T3 Code updates.",
        blockedByPolicy: "updates",
      },
      undefined,
      { kind: "managed", detail: "Acme manages T3 Code updates." },
    ],
    ["a check in progress", { ...required, status: "checking" }, undefined, { kind: "checking" }],
    [
      "an installation change whose check did not start",
      required,
      undefined,
      { kind: "retry", error: null },
    ],
    [
      "an available release",
      { ...required, status: "available", availableVersion: "1.1.0", message: "You must update." },
      undefined,
      { kind: "update", action: "download", error: null },
    ],
    [
      "a failed download",
      {
        ...required,
        status: "available",
        availableVersion: "1.1.0",
        errorContext: "download",
        message: "timeout",
      },
      undefined,
      { kind: "update", action: "download", error: "timeout" },
    ],
    [
      "a downloaded release",
      { ...required, status: "downloaded", availableVersion: "1.1.0", downloadedVersion: "1.1.0" },
      undefined,
      { kind: "update", action: "install", error: null },
    ],
    [
      "a download in progress",
      { ...required, status: "downloading", availableVersion: "1.1.0", downloadPercent: 42 },
      undefined,
      { kind: "downloading", percent: 42 },
    ],
    [
      "no compatible release",
      { ...required, status: "up-to-date", message: "You must update." },
      undefined,
      { kind: "retry", error: null },
    ],
    [
      "a failed check",
      { ...required, status: "error", errorContext: "check", message: "offline" },
      undefined,
      { kind: "retry", error: "offline" },
    ],
  ] as const)("offers the right step for %s", (_name, state, denial, expected) => {
    expect(resolveRequiredUpdateView(state, denial)).toEqual(expected);
  });
});
