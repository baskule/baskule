import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";
import { BASKULE_HOSTED } from "./baskule/flags";
import { startBaskuleStartup } from "./baskule/startup";

handleChunkLoadErrors();

if (BASKULE_HOSTED) startBaskuleStartup(window.location.pathname);

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = import("./main")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
