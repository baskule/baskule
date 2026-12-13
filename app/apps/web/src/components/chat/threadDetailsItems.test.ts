import { describe, expect, it } from "vite-plus/test";
import {
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";
const usage = THREAD_DETAILS_ITEMS.find((item) => item.id === "usage")!;

describe("thread details items", () => {
  it.each([
    { items: {}, usage: false },
    { items: { usage: false }, usage: false },
    { items: { usage: true }, usage: true },
  ])("resolves Usage from overrides: %o", (row) => {
    expect(resolveThreadDetailsVisibility({ threadDetailsItems: row.items }).usage).toBe(row.usage);
  });
  it.each([{}, { gitActions: false }])(
    "keeps Repositories where it was when Git actions changes: %o",
    (items) => {
      const settings = { threadDetailsItems: items };
      const before = resolveThreadDetailsVisibility(settings);
      const gitActions = THREAD_DETAILS_ITEMS.find((item) => item.id === "gitActions")!;
      const after = resolveThreadDetailsVisibility({
        threadDetailsItems: setThreadDetailsItem(settings, gitActions, !before.gitActions),
      });
      expect(after.gitActions).toBe(!before.gitActions);
      expect(after.repositories).toBe(before.repositories);
    },
  );
  it("stores only choices that differ from the default", () => {
    expect(setThreadDetailsItem({ threadDetailsItems: {} }, usage, true)).toEqual({ usage: true });
    expect(setThreadDetailsItem({ threadDetailsItems: { usage: true } }, usage, false)).toEqual({});
  });
});
