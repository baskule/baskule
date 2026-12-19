import { mSource, useMessages, type M } from "gt-react";

let current: M = mSource;

/**
 * Resolves a `msg()` message in the language on screen, at call time, for Baskule code outside
 * React. Components use `useMessages()` so they re-render on a switch. English until the provider
 * renders, which is also all a unit test without one gets.
 */
export const m = ((message, values) => current(message, values)) as M;

function setSource(source: M): void {
  current = source;
}

/** Rendered first under the GT provider, so everything after it resolves in the new language. */
export function BaskuleMessagesSource(): null {
  setSource(useMessages());
  return null;
}
