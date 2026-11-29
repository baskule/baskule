import type { Computerd } from "../computerd";

const MAX_BYTES = 50 * 1024;
const MAX_LINES = 2_000;

export async function clipToolOutput(text: string, computer: Computerd, signal?: AbortSignal) {
  const bytes = Buffer.from(text);
  const lines = text.split("\n");
  if (bytes.length <= MAX_BYTES && lines.length <= MAX_LINES) return text;
  const path = `/sandbox/space/tool-output/tool_${crypto.randomUUID()}.txt`;
  let saved = false;
  if (computer.configured && !signal?.aborted) {
    try {
      const response = await computer.exec({
        argv: ["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1" && find "$(dirname -- "$1")" -maxdepth 1 -type f -name "tool_*" -mmin +10080 -delete', "sh", path],
        stdin: bytes.toString("base64"),
        timeoutMs: 10_000,
      }, signal);
      const frames = await response.text();
      saved = response.ok && frames.split("\n").some(line => {
        if (!line) return false;
        const frame = JSON.parse(line) as { t: string; code?: number };
        return frame.t === "x" && frame.code === 0;
      });
    } catch {
      // The bounded preview is still available if the computer cannot save the full output.
    }
  }
  const preview = Buffer.from(lines.slice(0, MAX_LINES).join("\n")).subarray(0, MAX_BYTES).toString("utf8");
  return `${preview}\n\n[Output truncated${saved ? `; full output saved to ${path}` : ""}]`;
}
