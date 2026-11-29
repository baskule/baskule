import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { filterSharedServerPatch } from "./sharedSettings.ts";

const PI_DRIVER = ProviderDriverKind.make("pi");
// Every default provider is disabled until configured; these tests share selections between
// environments that have Pi set up.
const SETTINGS = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("pi")]: { driver: PI_DRIVER, enabled: true },
    [ProviderInstanceId.make("pi_work")]: { driver: PI_DRIVER, enabled: true },
  },
};

describe("filterSharedServerPatch", () => {
  it("holds the restart preference until the target's config loads", () => {
    const patch = { continueThreadsAfterServerUpdate: true, sidebarAutoSettleAfterDays: 7 };
    expect(filterSharedServerPatch(patch, undefined)).toEqual({ sidebarAutoSettleAfterDays: 7 });
    expect(filterSharedServerPatch(patch, DEFAULT_SERVER_SETTINGS)).toEqual(patch);
  });

  it.each([true, false])(
    "resets a disabled default provider only on the originating environment (%s)",
    (targetIsSource) => {
      const settings = {
        ...SETTINGS,
        providerInstances: {
          pi: { driver: PI_DRIVER, enabled: false, config: {} },
          pi_work: { driver: PI_DRIVER, enabled: true, config: {} },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("pi_work"),
          model: "anthropic/claude-opus-4-6",
        },
      };
      const patch = {
        textGenerationModelSelection: SETTINGS.textGenerationModelSelection,
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 7,
      };
      expect(filterSharedServerPatch(patch, settings, settings, targetIsSource)).toEqual({
        ...(targetIsSource
          ? { textGenerationModelSelection: SETTINGS.textGenerationModelSelection }
          : {}),
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 7,
      });
    },
  );

  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("pi_personal");
      const selection = {
        instanceId,
        model: "openai/gpt-5",
        options: [{ id: "variant", value: "low" }],
      };
      const instance = {
        driver:
          availability === "different-driver" ? ProviderDriverKind.make("other") : PI_DRIVER,
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: PI_DRIVER, enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});
