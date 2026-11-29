import * as NodeAsyncHooks from "node:async_hooks";

// Effect uses this scheduler to run continuations in their owning event.
const key = Symbol.for("baskule.bootScheduler");
const owners = (globalThis[key] ??= new NodeAsyncHooks.AsyncLocalStorage());

/** Capture a Promise dispatcher while the caller's boot event is retained with waitUntil. */
export function withBootScheduler(run, signal) {
  let pending = [];
  let wake;
  const arm = () => {
    new Promise((resolve) => {
      wake = resolve;
    }).then(() => {
      const batch = pending;
      pending = [];
      if (!signal?.aborted) arm();
      for (const start of batch) start();
    });
  };
  const schedule = (task) => {
    if (signal?.aborted) throw new Error("Space boot scheduler is closed");
    let cancelled = false;
    let cancel;
    pending.push(() => {
      if (cancelled) return;
      if (typeof globalThis.setImmediate === "function") {
        const timer = globalThis.setImmediate(task);
        cancel = () => globalThis.clearImmediate(timer);
      } else {
        const timer = setTimeout(task, 0);
        cancel = () => clearTimeout(timer);
      }
    });
    wake();
    return () => {
      cancelled = true;
      cancel?.();
    };
  };
  return owners.run(schedule, () => {
    arm();
    return run();
  });
}

/** Bind once per fiber dispatcher; a foreign request must not take ownership of its next yield. */
export const bindBootScheduler = () => {
  const owner = owners.getStore();
  if (!owner) throw new Error("Space boot scheduler context is missing");
  return owner;
};
