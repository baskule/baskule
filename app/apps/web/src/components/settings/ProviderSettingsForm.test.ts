import { describe, expect, it } from "vite-plus/test";
import { makeProviderSettingsSchema, ProviderDriverKind, TrimmedString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { providerClients } from "./providerDriverMeta";
import {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
} from "./ProviderSettingsForm";
describe("ProviderSettingsForm helpers", () => {
  it("keeps every masked field as a stored secret", () => {
    const settingsSchema = makeProviderSettingsSchema({
      token: TrimmedString.pipe(
        Schema.annotateKey({ providerSettingsForm: { control: "password" } }),
      ),
    });

    expect(deriveProviderSettingsFields({ settingsSchema })).toMatchObject([
      { key: "token", secret: true },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const pi = providerClients.get(ProviderDriverKind.make("pi"));
    expect(pi).toBeDefined();

    const binaryPath = deriveProviderSettingsFields(pi!).find((field) => field.key === "binaryPath");
    expect(binaryPath).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, binaryPath: "/usr/bin/pi" },
      binaryPath!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("exposes Pi's binary path and launch arguments", () => {
    const pi = providerClients.get(ProviderDriverKind.make("pi"));
    expect(pi).toBeDefined();
    expect(deriveProviderSettingsFields(pi!).map((field) => field.key)).toEqual([
      "binaryPath",
      "launchArgs",
    ]);
  });

  it("does not store a text value its field's schema rejects", () => {
    const settingsSchema = makeProviderSettingsSchema({
      endpoint: TrimmedString.check(Schema.isPattern(/^https?:\/\//)).pipe(
        Schema.annotateKey({ providerSettingsForm: { control: "text" } }),
      ),
    });
    const endpoint = deriveProviderSettingsFields({ settingsSchema }).find(
      (field) => field.key === "endpoint",
    );
    expect(endpoint).toBeDefined();

    for (const invalid of ["file:///tmp/server", "not-a-url"]) {
      expect(nextProviderConfigWithFieldValue({ launchArgs: "--x" }, endpoint!, invalid)).toEqual({
        launchArgs: "--x",
      });
    }
    expect(
      nextProviderConfigWithFieldValue({ launchArgs: "--x" }, endpoint!, "https://server.example"),
    ).toEqual({ launchArgs: "--x", endpoint: "https://server.example" });
  });

  it("stores false boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps rows when an equal value arrives with a new identity", () => {
    const draft = seedRowsDraft(["a"], toRows);
    expect(reconcileRowsDraft(draft, ["a"], equal, toRows)).toBe(draft);
  });

  it("keeps row ids when the published value echoes back", () => {
    const seeded = seedRowsDraft(["a"], toRows);
    const edited = { rows: [...seeded.rows, { id: 99, value: "" }], seen: seeded.seen };
    const draft = { ...edited, lastPublished: ["a", ""] };
    const next = reconcileRowsDraft(draft, ["a", ""], equal, toRows);
    expect(next.rows).toBe(draft.rows);
    expect(next.seen).toEqual(["a", ""]);
    expect(next.lastPublished).toBeUndefined();
  });

  it("reseeds rows when the value changes from outside", () => {
    const draft = { ...seedRowsDraft(["a"], toRows), lastPublished: ["b"] };
    const next = reconcileRowsDraft(draft, ["c"], equal, toRows);
    expect(next.rows.map((row) => row.value)).toEqual(["c"]);
    expect(next.lastPublished).toBeUndefined();
  });
});
