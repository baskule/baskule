// baskule: the right panel offers Files, Subagents and Side chat, plus the shared Browser in hosted
// builds. Terminal, diff and device surfaces stay hidden. Applied to RightPanelTabs' action lists, so
// the JSX and the props stay upstream's. Labels are the untranslated `msg` sources.

import { BASKULE_HOSTED, BASKULE_UI } from "./flags";

const SURFACES: ReadonlySet<string> = new Set([
  "Files",
  "Subagents",
  "Side chat",
  ...(BASKULE_HOSTED ? ["Browser"] : []),
]);

export function baskuleSurfaceActions<T extends { readonly label: string }>(
  actions: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return BASKULE_UI ? actions.filter((action) => SURFACES.has(action.label)) : actions;
}
