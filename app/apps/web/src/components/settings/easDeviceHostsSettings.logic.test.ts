import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  easDeviceHostRemoved,
  newEasDeviceHost,
  parseEasDeviceHostDraft,
} from "./easDeviceHostsSettings.logic";

describe("Expo device host settings", () => {
  it("rejects limits Expo does not allow", () => {
    expect(Option.isSome(parseEasDeviceHostDraft(newEasDeviceHost("eas")))).toBe(true);
    expect(
      Option.isNone(parseEasDeviceHostDraft({ ...newEasDeviceHost("eas"), maxSessionMinutes: 10 })),
    ).toBe(true);
    expect(
      Option.isNone(
        parseEasDeviceHostDraft({ ...newEasDeviceHost("eas"), maxSessionMinutes: 600 }),
      ),
    ).toBe(true);
    expect(Option.isNone(parseEasDeviceHostDraft({ ...newEasDeviceHost("eas"), label: " " }))).toBe(
      true,
    );
  });

  it("reports a host as removed only when every loaded environment dropped it", () => {
    const host = newEasDeviceHost("eas");
    expect(easDeviceHostRemoved([[], [host]], host.id)).toBe(false);
    expect(easDeviceHostRemoved([[], []], host.id)).toBe(true);
    expect(easDeviceHostRemoved([], host.id)).toBe(false);
  });
});
