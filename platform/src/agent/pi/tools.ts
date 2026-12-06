import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { Computerd } from "../computerd";

export function computerOperations(computer: Computerd, cwd: string, prepare: () => Promise<void>) {
  async function exec(
    argv: string[],
    options: { signal?: AbortSignal; stdin?: string; timeoutMs?: number; onData?: (data: Buffer) => void } = {},
  ) {
    await prepare();
    const { signal, stdin, timeoutMs, onData } = options;
    signal?.throwIfAborted();
    const id = `pi_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const abort = () => { void computer.kill(id, "KILL", 0).catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await computer.exec({
        argv, cwd, id, timeoutMs, stdin: stdin === undefined ? undefined : Buffer.from(stdin).toString("base64"),
      }, signal);
      if (!response.ok || !response.body) throw new Error(`Computer returned HTTP ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const output: Buffer[] = [];
      let stderr = "";
      let bytes = 0;
      let pending = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) throw new Error("Computer output ended without an exit status");
          const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            if (!line) continue;
            const frame = JSON.parse(line);
            if (frame.t === "x") return { code: Number(frame.code), output: Buffer.concat(output), stderr };
            if (frame.t === "err") throw new Error(String(frame.msg));
            if (frame.t !== "o" && frame.t !== "e") continue;
            const chunk = Buffer.from(frame.d, "base64");
            if (onData) onData(chunk);
            else if (frame.t === "e") stderr = (stderr + chunk.toString()).slice(-4096);
            else {
              bytes += chunk.length;
              if (bytes > 16 * 1024 * 1024) throw new Error("Computer output exceeds 16 MiB");
              output.push(chunk);
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  const checked = async (argv: string[], stdin?: string) => {
    const result = await exec(argv, { stdin });
    if (result.code !== 0) throw new Error(result.stderr || `Computer command exited with code ${result.code}`);
    return result.output;
  };
  // The approval hook checks the same filesystem that runs the tool. A missing
  // parent can be created by write, while any other inspection failure needs approval.
  const inspectPath = async (argv: string[]) => {
    const result = await exec(["env", "LC_ALL=C", ...argv]);
    if (result.code !== 0) {
      const error = new Error(result.stderr || "Computer filesystem inspection failed");
      if (result.code === 1 && result.stderr.trimEnd().endsWith(": No such file or directory")) {
        throw Object.assign(error, { code: "ENOENT" });
      }
      throw error;
    }
    return result.output.toString();
  };
  const approvalWorkspace = {
    cwd,
    realpath: async (path: string) => {
      const resolved = await inspectPath(["realpath", "-e", "-z", "--", path]);
      if (!resolved.endsWith("\0")) throw new Error("Missing computer path terminator");
      return resolved.slice(0, -1);
    },
    stat: async (path: string) => {
      const [type, links] = (await inspectPath(["stat", "-Lc", "%F\n%h", "--", path])).trimEnd().split("\n");
      return {
        isDirectory: () => type === "directory",
        isFile: () => type === "regular file" || type === "regular empty file",
        nlink: Number(links),
      };
    },
    lstat: (path: string) => inspectPath(["stat", "-c", "%f", "--", path]),
  };
  const bash: BashOperations = {
    exec: async (command, _cwd, { onData, signal, timeout }) => {
      const result = await exec(["bash", "-lc", command], {
        onData, signal, timeoutMs: timeout === undefined ? undefined : timeout * 1000,
      });
      return { exitCode: result.code };
    },
  };
  const exists = async (path: string) => (await exec(["test", "-e", path])).code === 0;
  const readFile = (path: string) => checked(["cat", "--", path]);
  const writeFile = async (path: string, content: string) => {
    await checked(["bash", "-c", 'cat > "$1"', "_", path], content);
  };
  return {
    approvalWorkspace,
    bash,
    read: { readFile, access: async (path: string) => { await checked(["test", "-r", path]); } },
    write: { writeFile, mkdir: async (path: string) => { await checked(["mkdir", "-p", "--", path]); } },
    edit: {
      readFile, writeFile,
      access: async (path: string) => { await checked(["test", "-r", path, "-a", "-w", path]); },
    },
    ls: {
      exists,
      stat: async (path: string) => {
        const directory = (await checked(["stat", "-Lc", "%F", "--", path])).toString().trim() === "directory";
        return { isDirectory: () => directory };
      },
      readdir: async (path: string) =>
        (await checked(["find", path, "-mindepth", "1", "-maxdepth", "1", "-printf", "%f\\0"]))
          .toString().split("\0").filter(Boolean),
    },
    find: {
      exists,
      glob: async (pattern: string, path: string, options: { ignore: string[]; limit: number }) => {
        const result = await exec([
          "rg", "--files", "--null", "--glob", pattern,
          ...options.ignore.flatMap(glob => ["--glob", `!${glob}`]), "--", path,
        ]);
        if (result.code > 1) throw new Error(result.stderr);
        return result.output.toString().split("\0").filter(Boolean).slice(0, options.limit);
      },
    },
    grep: async (pattern: string, path: string, signal?: AbortSignal) => {
      const result = await exec(["rg", "-n", "--", pattern, path], { signal });
      if (result.code > 1) throw new Error(result.stderr);
      return result.output.toString().slice(0, 30_000) || "No matches found";
    },
  };
}
