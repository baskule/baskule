import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  type LinkedPrompt,
  type NewThreadLink,
  parseNewThreadLink as parseNewThreadLinkWith,
  parseThreadLinkPrompt as parseThreadLinkPromptWith,
  PROMPT_LINK_MAX_PROMPT_LENGTH,
  type PromptLinkError,
  type PromptLinkResult,
} from "./promptLinks.ts";

export function promptLinkErrorMessage(error: PromptLinkError, resolve: M): string {
  switch (error) {
    case "prompt-too-long":
      return resolve(
        msg`This prompt is longer than ${{ maxLength: PROMPT_LINK_MAX_PROMPT_LENGTH.toLocaleString("en-US") }} characters, so T3 Code did not open it.`,
      );
    case "prompt-only-hidden":
      return resolve(
        msg(
          "This prompt had only hidden characters, so it may be malicious. T3 Code did not open it.",
        ),
      );
    case "unsupported-forge":
      return resolve(msg("Forge links are no longer supported. Open the URL in your browser."));
    case "missing-prompt":
      return resolve(msg("This link has no prompt."));
    case "unreadable-repository":
      return resolve(msg("This link names a repository T3 Code cannot read."));
  }
}

/** @public */
export function parseNewThreadLink(
  search: string,
  resolve: M = mSource,
): PromptLinkResult<NewThreadLink> {
  return parseNewThreadLinkWith(search, (error) => promptLinkErrorMessage(error, resolve));
}

/** @public */
export function parseThreadLinkPrompt(
  search: string,
  resolve: M = mSource,
): PromptLinkResult<LinkedPrompt | null> {
  return parseThreadLinkPromptWith(search, (error) => promptLinkErrorMessage(error, resolve));
}
