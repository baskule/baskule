import { assert, describe, it } from "@effect/vitest";
import {
  HOSTED_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
} from "./orchestrationInstructions.ts";

describe("Pi orchestration instructions", () => {
  // baskule: the agent's computer cannot read files written by a SpaceCell.
  it("only suggests file delivery when the agent can use secret files", () => {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, 'delivery: "file"');
    assert.include(HOSTED_ORCHESTRATION_INSTRUCTIONS, "`request_secret`");
    assert.notInclude(HOSTED_ORCHESTRATION_INSTRUCTIONS, 'delivery: "file"');
    assert.notInclude(HOSTED_ORCHESTRATION_INSTRUCTIONS, "sudo password");
    assert.notInclude(HOSTED_ORCHESTRATION_INSTRUCTIONS, "t3_theme_set");
  });
});
