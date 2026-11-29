import "@earendil-works/pi-coding-agent";
declare module "@earendil-works/pi-coding-agent" {
  function runRpcMode(
    runtime: import("@earendil-works/pi-coding-agent").AgentSessionRuntime,
    transport: { write: (line: string) => void },
  ): Promise<{ handleInputLine(line: string): Promise<void>; close(): Promise<void> }>;
}
