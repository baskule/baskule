import { describe, expect, it } from "vite-plus/test";
import { baskulePiRefusal } from "../../../../packages/provider-pi/src/server/baskuleFailures.ts";
import { usageAuthor } from "./usageAuthor.ts";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

describe("usage attribution and errors", () => {
  it("carries a readable limit error, code, reset time and status through provider failures", () => {
    const status = {
      window: "weekly",
      used: { tokens: 100, costUsd: 1 },
      limit: { tokens: 100 },
      resetsAt: "2026-10-26T00:00:00.000Z",
      blocked: true,
    };
    expect(
      baskulePiRefusal({
        kind: "usage_limit_reached",
        status,
      }),
    ).toMatchObject({
      class: "usage_limit",
      code: "usage_limit_reached",
      resetAt: status.resetsAt,
      retryable: false,
      usageWindowStatus: status,
      message: expect.stringContaining("resets at"),
    });
    expect(baskulePiRefusal({ kind: "usage_limit_reached", field: "broken" })).toBeUndefined();
    expect(baskulePiRefusal(new Error("other provider error"))).toBeUndefined();
  });
  it("tells members who can choose an AI provider when the installation has none", () => {
    expect(
      baskulePiRefusal({
        kind: "ai_not_configured",
        message: "ignored provider text",
      }),
    ).toEqual({
      class: "provider_error",
      code: "ai_not_configured",
      retryable: false,
      message:
        "No AI model is set up yet. An administrator needs to choose an AI provider in Admin → AI → Models.",
    });
    expect(baskulePiRefusal({ kind: "usage_limit_reached" })).toBeUndefined();
    expect(baskulePiRefusal(new Error("other provider error"))).toBeUndefined();
  });
  it("allows the user to retry when the limit check is unavailable", () => {
    expect(baskulePiRefusal({ kind: "usage_check_unavailable" })).toMatchObject({
      code: "usage_check_unavailable",
      retryable: true,
    });
  });
  it("assigns agent-created schedules to the active turn author, even after someone else queues a message", () => {
    const author = { id: "alice", name: "Alice" };
    const projection = {
      thread: {},
      runs: [
        { status: "waiting", userMessageId: "original" },
        { status: "queued", userMessageId: "queued" },
      ],
      messages: [
        { id: "original", author },
        { id: "queued", author: { id: "bob", name: "Bob" } },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    expect(usageAuthor(projection)).toEqual(author);
    expect(usageAuthor(undefined)).toBeUndefined();
  });
});
