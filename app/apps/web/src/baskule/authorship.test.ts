import { describe, expect, it } from "vite-plus/test";

import { escapeStopsRun } from "./authorship";

const alice = { id: "alice", name: "Alice" };
const bob = { id: "bob", name: "Bob" };
const projection = {
  runs: [
    { id: "run-1", userMessageId: "prompt-1" },
    { id: "run-2", userMessageId: "prompt-2" },
    { id: "run-3", userMessageId: "prompt-3" },
  ],
  messages: [
    { id: "prompt-1", author: alice },
    // A steer joins the run Bob started, and may be listed before its prompt.
    { id: "steer-2", author: alice },
    { id: "prompt-2", author: bob },
    // Run 3's prompt is missing; only a steer is loaded.
    { id: "steer-3", author: alice },
  ],
};

describe("escapeStopsRun", () => {
  it("stops only the run the reader started", () => {
    expect(escapeStopsRun(projection, "run-1", "alice")).toBe(true);
    expect(escapeStopsRun(projection, "run-1", "bob")).toBe(false);
  });

  it("does not take a steer's author for the starter", () => {
    expect(escapeStopsRun(projection, "run-2", "alice")).toBe(false);
    expect(escapeStopsRun(projection, "run-2", "bob")).toBe(true);
    expect(escapeStopsRun(projection, "run-3", "alice")).toBe(false);
  });

  it("leaves a run nobody signed, an unknown run and an unloaded chat alone", () => {
    const unsigned = {
      runs: [{ id: "run-1", userMessageId: "wake-1" }],
      messages: [{ id: "wake-1" }],
    };
    expect(escapeStopsRun(unsigned, "run-1", "alice")).toBe(false);
    expect(escapeStopsRun(projection, "run-9", "alice")).toBe(false);
    expect(escapeStopsRun(projection, null, "alice")).toBe(false);
    expect(escapeStopsRun(null, "run-1", "alice")).toBe(false);
  });

  it("always stops on a server without Baskule accounts", () => {
    expect(escapeStopsRun(null, "run-1", null)).toBe(true);
  });
});
