import * as Schema from "effect/Schema";
import { BASKULE_AI_NOT_CONFIGURED } from "@t3tools/contracts/baskule";
import { UsageWindowStatusSchema } from "@t3tools/contracts/baskule-usage";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

const decodeRefusal = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("usage_limit_reached"), status: UsageWindowStatusSchema }),
    Schema.Struct({ kind: Schema.Literal("usage_check_unavailable") }),
    Schema.Struct({ kind: Schema.Literal(BASKULE_AI_NOT_CONFIGURED.kind) }),
  ]),
);

export function baskulePiRefusal(value: unknown) {
  try {
    const refusal = decodeRefusal(value);
    switch (refusal.kind) {
      case "usage_limit_reached":
        return {
          ...makeProviderFailure({
            class: "usage_limit",
            code: refusal.kind,
            retryable: false,
            resetAt: refusal.status.resetsAt,
            message: `Your ${refusal.status.window} usage limit has been reached. It resets at ${refusal.status.resetsAt}.`,
          }),
          usageWindowStatus: refusal.status,
        };
      case "usage_check_unavailable":
        return makeProviderFailure({
          class: "provider_error",
          code: refusal.kind,
          retryable: true,
          message: "Usage limits could not be checked. Please try again.",
        });
      case "ai_not_configured":
        return makeProviderFailure({
          class: "provider_error",
          code: refusal.kind,
          retryable: false,
          message: BASKULE_AI_NOT_CONFIGURED.message,
        });
    }
  } catch {
    return undefined;
  }
}
