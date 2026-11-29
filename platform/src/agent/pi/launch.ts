export interface PiLaunch {
  readonly args: string[];
  readonly cwd?: string;
  readonly env: Record<string, string>;
}

const valueOptions = new Set([
  "--mode", "--session-dir", "--session", "--fork", "--provider", "--model", "--tools", "--extension", "--name",
]);

const switches = new Set(["--no-extensions", "--offline", "--no-session", "--no-tools", "--no-approve"]);

export function parseRpcLaunch(args: readonly string[]) {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (switches.has(arg)) flags.add(arg);
    else if (valueOptions.has(arg) && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) {
      values.set(arg, args[++i]!);
    } else throw new Error(`Unsupported Pi argument: ${arg}`);
  }
  if (values.get("--mode") !== "rpc") throw new Error("Expected Pi RPC mode");
  return { values, flags };
}
