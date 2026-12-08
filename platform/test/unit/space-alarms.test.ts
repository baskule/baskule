import { expect, it, vi } from "vitest";
import { SpaceAlarms } from "../../src/space/alarms";

function storage() {
  const keys = new Map<string, unknown>();
  let alarm: number | null = null;
  const operations = {
    get: async (key: string) => keys.get(key), put: async (key: string, v: unknown) => { keys.set(key, v); },
    delete: async (key: string | string[]) => Array.isArray(key) ? key.filter(k => keys.delete(k)).length : keys.delete(key),
    getAlarm: async () => alarm, setAlarm: async (t: number) => { alarm = t; }, deleteAlarm: async () => { alarm = null; },
  };
  return Object.assign(operations, {
    transaction: <T>(run: (txn: typeof operations) => Promise<T>) => run(operations),
  }) as unknown as DurableObjectStorage;
}

it("agent alarm cancellation preserves the space deadline and vice versa", async () => {
  const s = storage(), a = new SpaceAlarms(s), now = Date.now();
  await a.set("space", now + 60000); await a.set("agent", now + 5000);
  expect(await s.getAlarm()).toBe(now + 5000);
  await a.forAgent().deleteAlarm(); expect(await s.getAlarm()).toBe(now + 60000);
  await a.set("agent", now + 5000); await a.clear("space"); expect(await s.getAlarm()).toBe(now + 5000);
  await a.clear("agent"); expect(await s.getAlarm()).toBeNull();
});

it("a claimed agent alarm survives process loss before its handler completes", async () => {
  const s = storage(), first = new SpaceAlarms(s);
  await first.set("agent", Date.now());
  expect(await first.due()).toContain("agent");
  expect(await first.get("agent")).toBeNull();
  const restarted = new SpaceAlarms(s);
  expect(await restarted.due()).toContain("agent");
  expect(await s.getAlarm()).not.toBeNull();
  await restarted.complete(["agent"]);
  expect(await restarted.due()).toEqual([]);
  expect(await s.getAlarm()).toBeNull();
});

it("keeps the existing physical alarm when the earliest deadline stays the same", async () => {
  const s = storage(), a = new SpaceAlarms(s), now = Date.now();
  const set = vi.spyOn(s, "setAlarm");
  await a.set("space", now + 5_000);
  await a.set("agent", now + 60_000);
  expect(set).toHaveBeenCalledExactlyOnceWith(now + 5_000);
});

it("keeps a housekeeping deadline through the space check without a durable claim", async () => {
  const s = storage(), a = new SpaceAlarms(s), now = Date.now();
  await a.set("space", now);
  expect(await a.due(false)).toEqual([]);
  expect(await a.get("space")).toBe(now);
  expect(await s.get("baskule:alarm-running:space")).toBeUndefined();
  await a.set("space", now + 60_000);
  await a.complete([]);
  expect(await s.getAlarm()).toBe(now + 60_000);
});
