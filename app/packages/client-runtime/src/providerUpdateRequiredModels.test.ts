import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatProviderUpdateRequiredNotice,
  providerUpdateChannelLags,
} from "./providerUpdateRequiredModels.ts";

describe("formatProviderUpdateRequiredNotice", () => {
  it("does not ask for an update the install's own channel cannot deliver", () => {
    const pi = {
      driver: ProviderDriverKind.make("pi"),
      updateRequiredModels: [
        { slug: "pi/big-pickle", name: "Big Pickle", minVersion: "2.1.321" },
      ],
      versionAdvisory: {
        status: "current" as const,
        currentVersion: "2.1.311",
        latestVersion: "2.1.311",
        updateCommand: "npm install -g @pi/cli@latest",
        canUpdate: true,
        checkedAt: null,
        message: null,
      },
    };

    const notice = formatProviderUpdateRequiredNotice(pi);

    expect(notice).toBe(
      "Using Big Pickle requires Pi v2.1.321 or newer, but the newest this install can update to is v2.1.311. Install Pi another way or wait for a newer release.",
    );
    expect(providerUpdateChannelLags(pi)).toBe(true);
    expect(
      formatProviderUpdateRequiredNotice({
        ...pi,
        versionAdvisory: { ...pi.versionAdvisory, updateCommand: null },
      }),
    ).toBe(
      "Using Big Pickle requires Pi v2.1.321 or newer, but the newest this install can update to is v2.1.311. Install Pi another way or wait for a newer release.",
    );
    expect(
      formatProviderUpdateRequiredNotice({
        ...pi,
        versionAdvisory: { ...pi.versionAdvisory, latestVersion: "2.1.330" },
      }),
    ).toBe("Update Pi to v2.1.321 or newer to use Big Pickle.");
    expect(
      providerUpdateChannelLags({
        ...pi,
        versionAdvisory: { ...pi.versionAdvisory, latestVersion: "2.1.330" },
      }),
    ).toBe(false);
  });
});
