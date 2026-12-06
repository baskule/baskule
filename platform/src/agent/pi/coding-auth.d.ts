declare module "pi-cell:auth" {
  export const AuthStorage: {
    inMemory(data: Record<string, { type: "api_key"; key: string }>): import("@earendil-works/pi-ai").CredentialStore;
  };
}

declare module "pi-cell:inline-extension" {
  type Pi = typeof import("@earendil-works/pi-coding-agent");
  export function loadExtensionFromFactory(
    factory: import("@earendil-works/pi-coding-agent").ExtensionFactory,
    cwd: string,
    bus: ReturnType<Pi["createEventBus"]>,
    runtime: ReturnType<Pi["createExtensionRuntime"]>,
    path?: string,
  ): Promise<ReturnType<Pi["DefaultResourceLoader"]["prototype"]["getExtensions"]>["extensions"][number]>;
}

declare module "pi-cell:t3-extension" {
  export function createT3Extension(
    process: { env: Record<string, string | undefined>; argv: readonly string[] },
    fetcher: typeof fetch,
    readSkill: (path: string) => Promise<string>,
    workspace: ReturnType<typeof import("./tools").computerOperations>["approvalWorkspace"],
  ): import("@earendil-works/pi-coding-agent").ExtensionFactory;
}

declare module "pi-cell:quickjs.wasm" {
  const wasm: import("@earendil-works/pi-codemode/portable").CodemodeWasmModule;
  export default wasm;
}
