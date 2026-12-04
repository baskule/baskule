import { createLocalAdapter } from "./localAdapter.mjs";

export const createAdapter = (options) => createLocalAdapter("workerd", options);
