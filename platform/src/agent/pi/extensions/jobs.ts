import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { SqlClient } from "effect/sql/SqlClient";
import { Type } from "typebox";
import type { Computerd } from "../../computerd";
import { activePiRun, authorQuery, resolveRunAuthor, type TurnAuthor } from "../../turn-author";

interface Job {
  id: string;
  chatId: string;
  author: TurnAuthor;
  command: string;
  startedAt: number;
  exit?: number;
}

export interface JobWake {
  id: string;
  chatId: string;
  author: TurnAuthor;
  exit: number;
}

const PREFIX = "baskule:pi-job:";
const completedPrefix = (chatId: string) => `baskule:pi-job-completed:${encodeURIComponent(chatId)}:`;
const POLL_MS = 5_000;

const launch = `
set -eu
dir=$1
mkdir -p -- "$(dirname -- "$dir")"
mkdir -- "$dir"
nohup bash -c '
  dir=$1
  command=$2
  bash -lc "$command"
  code=$?
  printf "%s\\n" "$code" > "$dir/exit.tmp"
  mv -- "$dir/exit.tmp" "$dir/exit"
' baskule-job "$dir" "$2" > "$dir/output" 2>&1 </dev/null &
printf "%s\\n" "$!" > "$dir/pid"
`;

const inspect = `
dir=$1
if [ -f "$dir/exit" ]; then
  cat -- "$dir/exit"
elif [ -s "$dir/pid" ] && kill -0 "$(cat -- "$dir/pid")" 2>/dev/null; then
  printf 'running\\n'
else
  printf 'missing\\n'
fi
`;

const jobDir = (id: string) => `/sandbox/space/.baskule/jobs/${id}`;

export class PiJobs {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly sql: SqlClient,
    private readonly computer: Computerd,
    private readonly schedule: (at: number) => Promise<void>,
  ) {}

  private list() { return this.storage.list<Job>({ prefix: PREFIX }); }

  private async chatId(sessionFile: string) {
    const run = await activePiRun(sessionFile, authorQuery(this.sql));
    if (!run) throw new Error("Background jobs require an active chat turn.");
    return run.chatId;
  }

  async start(input: { sessionFile: string; cwd: string; command: string }) {
    const query = authorQuery(this.sql);
    const run = await activePiRun(input.sessionFile, query);
    const author = run && await resolveRunAuthor(run.turnId, query);
    if (!run || !author) throw new Error("Background jobs require a chat turn with an author.");
    const id = crypto.randomUUID();
    const job: Job = {
      id, chatId: run.chatId, author,
      command: input.command, startedAt: Date.now(),
    };
    const result = await this.computer.run(["bash", "-c", launch, "baskule-job", jobDir(id), job.command], { cwd: input.cwd });
    if (result.code !== 0) throw new Error(result.error || result.stderr || "Could not start background job");
    await this.storage.put(PREFIX + id, job);
    await this.schedule(Date.now() + POLL_MS);
    return { id, status: "running" };
  }

  async output(sessionFile: string, jobId: string) {
    const chatId = await this.chatId(sessionFile);
    const job = (await this.storage.get<Job>(PREFIX + jobId)) ??
      await this.storage.get<Job>(completedPrefix(chatId) + jobId);
    if (!job || job.chatId !== chatId) throw new Error("Job not found in this chat.");
    const result = await this.computer.run(["tail", "-c", "16384", "--", jobDir(job.id) + "/output"]);
    if (result.code !== 0) throw new Error(result.error || result.stderr);
    return { id: job.id, status: job.exit === undefined ? "running" : "completed", exitCode: job.exit, output: result.stdout };
  }

  async summaries(sessionFile: string) {
    const chatId = await this.chatId(sessionFile);
    // Read the archive after pending jobs so a concurrent delivery remains visible.
    const pending = await this.list();
    const completed = await this.storage.list<Job>({ prefix: completedPrefix(chatId) });
    const jobs = new Map([...pending.values(), ...completed.values()].map(job => [job.id, job]));
    return [...jobs.values()]
      .filter(job => job.chatId === chatId)
      .map(job => ({ id: job.id, command: job.command, status: job.exit === undefined ? "running" : "completed", exitCode: job.exit }));
  }

  async poll(wake: (job: JobWake) => Promise<void>) {
    for (const [key, job] of await this.list()) {
      let exit = job.exit;
      if (exit === undefined) {
        await this.schedule(Date.now() + POLL_MS);
        const result = await this.computer.run(["bash", "-c", inspect, "baskule-job", jobDir(job.id)]);
        if (result.code !== 0) continue;
        const status = result.stdout.trim();
        if (status === "running" || (status === "missing" && Date.now() - job.startedAt < 30_000)) continue;
        exit = status === "missing" ? 125 : Number(status);
        if (!Number.isInteger(exit)) continue;
        await this.storage.put(key, { ...job, exit });
      }
      await wake({ id: job.id, chatId: job.chatId, author: job.author, exit });
      await this.storage.put(completedPrefix(job.chatId) + job.id, { ...job, exit });
      await this.storage.delete(key);
    }
  }
}

export function jobsExtension(pi: ExtensionAPI, jobs: PiJobs, prepare: (cwd: string) => Promise<void>) {
  const sessionFile = (ctx: ExtensionToolContext) => {
    const path = ctx.sessionManager.getSessionFile();
    if (!path) throw new Error("Background jobs require a saved Pi session.");
    return path;
  };
  pi.registerTool({
    name: "background_bash",
    label: "Background shell",
    description: "Start a long-running shell command. The chat is notified when it finishes. Use job_output to read its output.",
    parameters: Type.Object({ command: Type.String() }),
    async execute(_id, { command }, _signal, _update, ctx) {
      await prepare(ctx.cwd);
      const details = await jobs.start({ sessionFile: sessionFile(ctx), cwd: ctx.cwd, command });
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  pi.registerTool({
    name: "job_output",
    label: "Job output",
    description: "Read the latest output and status of a background shell job.",
    parameters: Type.Object({ job_id: Type.String() }),
    async execute(_id, { job_id }, _signal, _update, ctx) {
      const details = await jobs.output(sessionFile(ctx), job_id);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  pi.registerTool({
    name: "job_list",
    label: "Background jobs",
    description: "List background shell jobs started in this chat.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const details = await jobs.summaries(sessionFile(ctx));
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
}
