import {
  createAgentSession,
  createAgentSessionRuntime,
  createBashToolDefinition,
  createEditToolDefinition,
  createEventBus,
  createExtensionRuntime,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  ModelRuntime,
  runRpcMode,
  SessionManager,
  SettingsManager,
  type Extension,
  type ExtensionAPI,
  type ResourceLoader,
  type RpcCommand,
} from "@earendil-works/pi-coding-agent";
import { createProvider, type Model } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { AuthStorage } from "pi-cell:auth";
import { loadExtensionFromFactory } from "pi-cell:inline-extension";
import { createT3Extension } from "pi-cell:t3-extension";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { BASKULE_AI_NOT_CONFIGURED, BASKULE_AI_PROVIDERS } from "../../../../app/packages/contracts/src/baskule";
import { ASSISTANT_PROMPT, UNCONFIGURED_AI, type AgentEnv } from "../config";
import type { Computerd } from "../computerd";
import type { PluginMcpProxy } from "../plugin-mcp";
import type { piSkills } from "../plugin-skills";
import { registerCodeMode } from "./codemode";
import { MODEL_ONLY_MCP_PREFIXES, registerMcpTools, withMcpAppContext } from "./mcp";
import { registerWebTools } from "./web";
import { parseRpcLaunch, type PiLaunch } from "./launch";
import { withSessionFiles, type SessionFiles } from "./session-files";
import { computerOperations } from "./tools";
import type { PiUsageSession, UsageReporter } from "../usage";
import { jobsExtension, type PiJobs } from "./extensions/jobs";
import { questionExtension } from "./extensions/question";

const providerApis = {
  anthropic: { api: "anthropic-messages", streams: anthropicMessagesApi },
  custom: { api: "openai-completions", streams: openAICompletionsApi },
  mistral: { api: "openai-completions", streams: openAICompletionsApi },
  opencode: { api: "openai-completions", streams: openAICompletionsApi },
  openai: { api: "openai-responses", streams: openAIResponsesApi },
} as const;

async function createModelRuntime(ai: AgentEnv["AI"]) {
  const { providerId, baseUrl, model: configured } = ai ?? UNCONFIGURED_AI;
  const provider = BASKULE_AI_PROVIDERS[providerId];
  const key = ai ? (provider.keyless ? "public" : ai.apiKey) : "not-configured";
  const { api, streams } = providerApis[providerId];
  const model: Model<typeof api> = {
    id: configured.id,
    name: configured.name,
    api,
    provider: providerId,
    baseUrl: providerId === "anthropic" ? baseUrl.replace(/\/v1\/?$/, "") : baseUrl,
    input: configured.image ? ["text", "image"] : ["text"],
    reasoning: configured.settings.reasoning === true,
    cost: {
      input: configured.cost?.input ?? 0,
      output: configured.cost?.output ?? 0,
      cacheRead: configured.cost?.cache_read ?? 0,
      cacheWrite: configured.cost?.cache_write ?? 0,
    },
    contextWindow: configured.limit.context,
    maxTokens: configured.limit.output,
  };
  const modelRuntime = await ModelRuntime.create({
    credentials: AuthStorage.inMemory({ [providerId]: { type: "api_key", key } }),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(createProvider({
    id: providerId,
    name: provider.name,
    models: [model],
    api: streams(),
    auth: { apiKey: {
      name: provider.name,
      resolve: async ({ credential }) => credential?.key ? { auth: { apiKey: credential.key } } : undefined,
    } },
  }));
  return { model, modelRuntime };
}

function usageSession(manager: SessionManager): PiUsageSession | undefined {
  const file = manager.getSessionFile();
  if (file) return { id: manager.getSessionId(), file, entryCount: manager.getEntryCount() };
}

export async function openPi(input: {
  launch: PiLaunch;
  ai: AgentEnv["AI"];
  computer: Computerd;
  prepare: (cwd: string) => Promise<void>;
  files: SessionFiles;
  sessionDir: string;
  write: (line: string, session?: PiUsageSession) => void;
  usage?: UsageReporter;
  jobs?: PiJobs;
  skills: ReturnType<typeof piSkills>;
  plugins: readonly PluginMcpProxy[];
  mcpFetch: typeof fetch;
}) {
  const { launch, ai, computer, files } = input;
  const { values, flags } = parseRpcLaunch(launch.args);
  const cwd = launch.cwd ?? "/sandbox/space";
  const dir = values.get("--session-dir") ?? input.sessionDir;
  const source = values.get("--fork") ?? values.get("--session");
  if (source) await files.load(source);
  return withSessionFiles(files, async () => {
    const { model, modelRuntime } = await createModelRuntime(ai);
    const requestedProvider = values.get("--provider");
    const requestedModel = values.get("--model");
    if ((requestedProvider && requestedProvider !== model.provider) || (requestedModel && requestedModel !== model.id)) {
      throw new Error("Pi can only use the model configured for this installation");
    }
    const settingsManager = SettingsManager.inMemory({
      images: { autoResize: false },
      compaction: { enabled: true, reserveTokens: Math.max(Math.ceil(model.contextWindow * 0.15), 16_384) },
    });
    const sessionManager = flags.has("--no-session") ? SessionManager.inMemory(cwd)
      : source === undefined ? SessionManager.create(cwd, dir)
      : values.has("--fork") ? SessionManager.forkFrom(source, cwd, dir)
      : SessionManager.open(source, dir, cwd);
    const name = values.get("--name");
    if (name) sessionManager.appendSessionInfo(name);
    let extensionApi: ExtensionAPI | undefined;
    let appContext = "";
    const runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const operations = computerOperations(computer, cwd, () => input.prepare(cwd));
      const extensionRuntime = createExtensionRuntime();
      const eventBus = createEventBus();
      const extensions: Extension[] = [];
      const noTools = flags.has("--no-tools");
      const skills = input.skills;
      extensions.push(await loadExtensionFromFactory(async pi => {
        pi.on("session_start", () => { appContext = ""; });
        // Apply the current snapshot at request time so a changed or cleared note stays out of session history.
        pi.on("context_with_system", event => appContext ? { messages: withMcpAppContext(event.messages, appContext) } : undefined);
        if (!noTools) {
          pi.on("user_bash", () => ({ operations: operations.bash }));
          registerCodeMode(pi, computer, () => import("pi-cell:quickjs.wasm").then(module => module.default));
          registerWebTools(pi, computer, modelRuntime, {
            check: async () => {
              const session = usageSession(sessionManager);
              if (!session || !input.usage) return true;
              await files.flush();
              return !(await input.usage.beforeTurn(session, { recheck: true }));
            },
            record: (provider, model, usage) => { sessionManager.appendUsage("web_search", provider, model, usage); },
          });
          await registerMcpTools(pi, input.plugins);
          questionExtension(pi);
          if (input.jobs) jobsExtension(pi, input.jobs, input.prepare);
          extensionApi = pi;
        }
      }, cwd, eventBus, extensionRuntime));
      const extension = values.get("--extension");
      if (extension && !flags.has("--no-extensions")) {
        if (extension !== launch.env.T3_PI_MCP_EXTENSION_PATH || !extension.endsWith("/pi-t3-mcp-extension.ts")) {
          throw new Error("Pi can only load the bundled T3 extension");
        }
        extensions.push(await loadExtensionFromFactory(
          createT3Extension(
            { env: launch.env, argv: [...launch.args, "--no-approve"] },
            input.mcpFetch,
            async path => skills.find(skill => skill.filePath === path)?.managedContent ?? readFile(path, "utf8"),
            operations.approvalWorkspace,
          ),
          cwd, eventBus, extensionRuntime, extension,
        ));
      }
      const resourceLoader: ResourceLoader = {
        getExtensions: () => ({ extensions, errors: [], runtime: extensionRuntime }),
        getSkills: () => ({ skills, diagnostics: [] }),
        getPrompts: () => ({ prompts: [], diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
        getSystemPrompt: () => ASSISTANT_PROMPT,
        getSystemPromptSource: () => undefined,
        getAppendSystemPrompt: () => [],
        getAppendSystemPromptSources: () => [],
        extendResources: () => {},
        reload: async () => {},
      };
      const grep = createGrepToolDefinition(cwd);
      const tools = noTools ? [] : [
        defineTool(createBashToolDefinition(cwd, { operations: operations.bash, exposeSessionEnvironment: false })),
        defineTool(createReadToolDefinition(cwd, { operations: operations.read, autoResizeImages: false })),
        defineTool(createWriteToolDefinition(cwd, { operations: operations.write })),
        defineTool(createEditToolDefinition(cwd, { operations: operations.edit })),
        defineTool(createFindToolDefinition(cwd, { operations: operations.find })),
        defineTool(createLsToolDefinition(cwd, { operations: operations.ls })),
        defineTool({
          ...grep,
          execute: async (_id, args, signal) => ({
            content: [{ type: "text", text: await operations.grep(args.pattern, resolve(cwd, args.path ?? "."), signal) }],
            details: undefined,
          }),
        }),
      ];
      const selected = values.get("--tools")?.split(",") ??
        [
          ...tools.map(tool => tool.name), "execute", "webfetch", "websearch", "question",
          ...(input.jobs ? ["background_bash", "job_output", "job_list"] : []),
          ...MODEL_ONLY_MCP_PREFIXES.map(prefix => prefix + "*"),
        ];
      const services = { cwd, agentDir, settingsManager, modelRuntime, resourceLoader, diagnostics: [] };
      return {
        ...await createAgentSession({
          ...services, model, sessionManager, sessionStartEvent,
          noTools: "all", tools: noTools ? [] : selected, customTools: tools,
        }),
        services,
        diagnostics: [],
      };
    }, { cwd, agentDir: "/tmp/pi-cell", sessionManager });
    const rpc = await runRpcMode(runtime, { write: line => {
      input.write(line, JSON.parse(line).type === "agent_settled" ? usageSession(runtime.session.sessionManager) : undefined);
    } });
    return {
      get active() { return !runtime.session.isIdle; },
      abort: () => withSessionFiles(files, () => runtime.session.abort()),
      close: () => withSessionFiles(files, rpc.close),
      async write(line: string, signal: AbortSignal) {
        const command: RpcCommand & { baskuleJobWake?: boolean; baskuleAppContext?: unknown } = JSON.parse(line);
        if (["prompt", "steer", "follow_up", "compact"].includes(command.type)) {
          signal.throwIfAborted();
          const session = usageSession(runtime.session.sessionManager);
          const refusal = !ai
            ? BASKULE_AI_NOT_CONFIGURED
            : session && await input.usage?.beforeTurn(session);
          signal.throwIfAborted();
          if (refusal) {
            input.write(JSON.stringify({
              type: "response", id: command.id, command: command.type, success: false,
              error: refusal.message, baskuleRefusal: refusal,
            }) + "\n");
            return;
          }
        }
        if (command.type === "prompt") {
          appContext = typeof command.baskuleAppContext === "string" ? command.baskuleAppContext : "";
        }
        if (command.type === "prompt" && command.baskuleJobWake === true && extensionApi) {
          const wake = extensionApi;
          withSessionFiles(files, () => wake.sendMessage({
            customType: "baskule-job-completion",
            content: command.message,
            display: false,
          }, { deliverAs: "followUp", triggerTurn: true }));
          input.write(JSON.stringify({ type: "response", id: command.id, command: command.type, success: true }) + "\n");
          return;
        }
        if (command.type === "switch_session" && typeof command.sessionPath === "string") {
          await files.load(command.sessionPath);
        }
        if (
          command.type === "set_model" &&
          (command.provider !== model.provider || command.modelId !== model.id)
        ) {
          line = JSON.stringify({ ...command, provider: model.provider, modelId: model.id });
        }
        const abortCompaction = () => runtime.session.abortCompaction();
        const unsubscribe = command.type === "compact" ? runtime.session.subscribe(event => {
          // Pi creates its compaction controller after waiting for the running turn to stop.
          if (event.type === "compaction_start" && signal.aborted) abortCompaction();
        }) : undefined;
        if (unsubscribe) signal.addEventListener("abort", abortCompaction, { once: true });
        try { await withSessionFiles(files, () => rpc.handleInputLine(line)); }
        finally {
          unsubscribe?.();
          signal.removeEventListener("abort", abortCompaction);
        }
        await files.flush();
      },
    };
  });
}

export type PiProcess = Awaited<ReturnType<typeof openPi>>;
