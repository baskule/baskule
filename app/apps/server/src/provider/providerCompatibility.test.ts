import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as ModelManifest from "./ModelManifest.ts";
import {
  applyProviderCompatibility,
  ProviderCompatibilityPolicy,
  resolveProviderCompatibility,
} from "./providerCompatibility.ts";
const driver = ProviderDriverKind.make("codex");
const policy: ProviderCompatibilityPolicy = {
  driver,
  t3CodeRange: ">=0.0.0",
  recommendedVersion: "2.0.0",
  recommendedRange: ">=2.0.0 <3.0.0",
  ranges: [
    { range: "<1.0.0", status: "broken" },
    { range: ">=1.0.0 <1.5.0", status: "unsupported" },
    { range: ">=1.5.0 <2.0.0", status: "graceful" },
    { range: ">=2.0.0 <3.0.0", status: "supported" },
  ],
};
const provider: ServerProvider = {
  driver,
  instanceId: ProviderInstanceId.make("codex-work"),
  enabled: true,
  installed: true,
  version: "0.9.0",
  status: "error",
  message: "Authentication failed",
  checkedAt: "2026-09-22T00:00:00Z",
  auth: { status: "unauthenticated" },
  models: [],
  skills: [],
  slashCommands: [],
};

describe("provider compatibility", () => {
  it("offers Homebrew metadata recovery only while installed and latest versions are incompatible", () => {
    const versionAdvisory = {
      status: "current",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      canUpdate: true,
      updateCommand: "brew upgrade --cask codex",
      checkedAt: provider.checkedAt,
      message: null,
    } as const;
    for (const [version, command] of [
      ["1.0.0", "brew upgrade --cask codex"],
      ["0.9.0", "brew upgrade codex"],
    ] as const) {
      const stale = {
        ...provider,
        version,
        versionAdvisory: {
          ...versionAdvisory,
          currentVersion: version,
          latestVersion: version,
          updateCommand: command,
        },
      };
      const result = applyProviderCompatibility(stale, [policy], []);
      assert.include(result.compatibilityAdvisory?.message ?? "", `brew update && ${command}`);
      assert.include(result.compatibilityAdvisory?.message ?? "", "environment's host");
      assert.include(result.compatibilityAdvisory?.message ?? "", "refresh provider status");
      assert.strictEqual(result.message, provider.message);
      assert.deepStrictEqual(result.versionAdvisory, stale.versionAdvisory);

      const refreshed = applyProviderCompatibility(
        { ...result, versionAdvisory: { ...stale.versionAdvisory, latestVersion: "2.0.0" } },
        [policy],
        [],
      );
      assert.strictEqual(refreshed.compatibilityAdvisory?.latestVersionStatus, "supported");
      assert.notInclude(refreshed.compatibilityAdvisory?.message ?? "", "brew update");
    }

    for (const advisory of [
      { ...versionAdvisory, updateCommand: "npm install -g @openai/codex@latest" },
      { ...versionAdvisory, updateCommand: null, canUpdate: false },
      { ...versionAdvisory, latestVersion: null },
      { ...versionAdvisory, latestVersion: "9.0.0" },
    ]) {
      const result = applyProviderCompatibility(
        { ...provider, versionAdvisory: advisory },
        [policy],
        [],
      );
      assert.notInclude(result.compatibilityAdvisory?.message ?? "", "brew update");
    }
  });

  it("bundles a compatibility policy for every built-in harness", () => {
    for (const builtIn of BUILT_IN_DRIVERS) {
      assert.isDefined(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          builtIn.driverKind,
          null,
          "0.1.3",
        ),
        `Missing bundled compatibility policy for ${builtIn.driverKind}`,
      );
    }
  });

  it("supports embedded Pi and rejects versions before the RPC baseline", () => {
    const policy = ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility;
    const pi = ProviderDriverKind.make("pi");
    assert.strictEqual(
      resolveProviderCompatibility(policy, pi, "1.7.0")?.status,
      "supported",
    );
    assert.strictEqual(resolveProviderCompatibility(policy, pi, "0.84.2")?.status, "broken");
  });

  it("classifies boundaries and treats unlisted versions and release tags as unknown", () => {
    for (const [version, expected] of [
      ["0.9.9", "broken"],
      ["1.0.0", "unsupported"],
      ["1.5.0", "graceful"],
      ["2.0.0", "supported"],
      ["v2.0.0", "supported"],
      ["3.0.0", "unknown"],
      ["2.0.0-beta.1", "unknown"],
      [null, "unknown"],
    ] as const) {
      assert.strictEqual(resolveProviderCompatibility([policy], driver, version)?.status, expected);
    }
  });

  it("relaxes remote policy without losing probe errors, and falls back when a policy is omitted", () => {
    const broken = applyProviderCompatibility(provider, [], [policy]);
    assert.strictEqual(broken.compatibilityAdvisory?.status, "broken");
    const relaxed = { ...policy, ranges: [{ range: ">=0.0.0", status: "supported" as const }] };
    const supported = applyProviderCompatibility(broken, [relaxed], [policy]);
    assert.strictEqual(supported.compatibilityAdvisory?.status, "supported");
    assert.strictEqual(supported.status, "error");
    assert.strictEqual(supported.message, "Authentication failed");
    assert.strictEqual(
      applyProviderCompatibility(supported, [{ ...policy, t3CodeRange: "<0.0.0" }], [policy])
        .compatibilityAdvisory?.status,
      "broken",
    );
    const removed = applyProviderCompatibility(supported, [], []);
    assert.isUndefined(removed.compatibilityAdvisory);
    assert.strictEqual(removed.status, "error");
    assert.strictEqual(removed.message, "Authentication failed");
    assert.isUndefined(
      applyProviderCompatibility({ ...broken, enabled: false }, [], [policy]).compatibilityAdvisory,
    );
    assert.isUndefined(
      applyProviderCompatibility({ ...broken, installed: false }, [], [policy])
        .compatibilityAdvisory,
    );
  });
});
