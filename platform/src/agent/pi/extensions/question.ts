import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Adapted from Pi's MIT-licensed examples/extensions/question.ts.
export function questionExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "question",
    label: "Question",
    description: "Ask the user a question when their input is needed to proceed.",
    parameters: Type.Object({
      question: Type.String(),
      options: Type.Optional(Type.Array(Type.Object({
        label: Type.String(),
        description: Type.Optional(Type.String()),
      }))),
    }),
    executionMode: "sequential",
    async execute(_id, { question, options }, signal, _update, ctx) {
      const choices = options?.map(({ label, description }) => description ? `${label} — ${description}` : label);
      const writeIn = "Type something.";
      const choice = ctx.hasUI && choices?.length
        ? await ctx.ui.select(question, [...choices, writeIn], { signal })
        : undefined;
      const answer = ctx.hasUI && (!choices?.length || choice === writeIn)
        ? await ctx.ui.input(question, undefined, { signal })
        : choice;
      return {
        content: [{ type: "text", text: answer ?? "The user did not answer." }],
        details: { question, answer: answer ?? null },
      };
    },
  });
}
