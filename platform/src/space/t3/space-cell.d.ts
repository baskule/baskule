import type { PushNotification } from "../../../../app/packages/contracts/src/baskulePush";
// Types of the T3 workerd bundle (`space-cell.js`, built from the fork's
// apps/server/src/baskule/workerd/ by ../sync-bundle.sh). Keep in sync with spaceServer.ts there.
export interface DoSqlStorage {
  readonly sql: {
    exec(query: string, ...bindings: ReadonlyArray<unknown>): {
      readonly columnNames: ReadonlyArray<string>;
      raw(): IterableIterator<ReadonlyArray<unknown>>;
    };
    readonly databaseSize?: number;
  };
  transaction<T>(closure: () => Promise<T>): Promise<T>;
}

export interface SpaceDatabase { readonly client: unknown; readonly stats: SpaceServer["sqlStats"]; }
interface SpaceAttachmentFiles {
  sweep(): Promise<number | null>;
  wipe(): Promise<void>;
}
export function makePiSessionFiles(storage: DoSqlStorage, sql: unknown, baseDir: string): import("../../agent/pi/session-files").PiSessionFiles;
export function createSpaceSqlClient(storage: DoSqlStorage): Promise<SpaceDatabase>;
export function readSpaceDescriptor(request: Request, storage: DoSqlStorage, spaceId: string): Promise<Response>;
export function readSpaceShell(request: Request, database: SpaceDatabase): Promise<Response | undefined>;

export interface SpaceServerConfig {
  readonly onRelease?: (release: () => void) => () => void;
  readonly push?: { deliver: (notification: PushNotification, environmentId: string) => Promise<void>; changed: () => Promise<void> };
  readonly spaceId: string;
  readonly storage: DoSqlStorage;
  readonly attachments: SpaceAttachmentFiles;
  readonly database?: SpaceDatabase;
  readonly agentFetch: (request: Request) => Promise<Response>;
  readonly computerdUrl?: string | undefined;
  readonly computerdToken?: string | undefined;
  readonly otlpTracesUrl?: string | undefined;
  readonly llmModel: string;
  readonly llmProviderId: string;
  readonly logLevel?: "Debug" | "Info" | "Warn" | "Error" | undefined;
  readonly onSocketOpen?: (() => () => void) | undefined;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly publicOrigin?: string | undefined;
}

export interface SpaceSocket {
  readonly userId: string;
  readonly sessionId: string;
  close(code: number, reason: string): void;
}

export interface SpaceServer {
  readonly bootMs: number;
  readonly sqlStats: Record<string, number>;
  fetch(request: Request): Promise<Response>;
  sockets(): ReadonlyArray<SpaceSocket>;
  revoke(target: { readonly userId?: string; readonly sessionId?: string }): Promise<{ readonly revoked: number; readonly closed: number }>;
  activeRuns(): number;
  isPushCurrent(eventId: string, threadId: string): Promise<boolean>;
  drainPushEffects(): Promise<void>;
  nextWakeAt(): number | null;
  stopActiveRuns(reason: string): Promise<number>;
  /** unsnoozes (and marks unread) the chats whose snooze is due; returns how many. */
  wakeDueSnoozes(): Promise<number>;
  wakePiJob(job: import("../../agent/pi/extensions/jobs").JobWake): Promise<void>;
  dispose(): Promise<void>;
}

export declare const CHATS_ROOT: string;
export declare const SANDBOX_ROOT: string;
export declare const SPACES_HOME: string;
export declare function createSpaceServer(config: SpaceServerConfig): Promise<SpaceServer>;
export declare function classifyRoute(
  method: string,
  pathname: string,
  isUpgrade: boolean,
): { readonly allow: true } | { readonly allow: false; readonly status: number; readonly reason: string };
export declare const BASKULE_ALLOWED_METHODS: ReadonlySet<string>;
export declare const BASKULE_ALLOWED_COMMANDS: ReadonlySet<string>;
export declare function makeSpaceAttachmentFiles(config: {
  storage: Pick<DoSqlStorage, "sql">;
  baseDir: string;
  spaceId: string;
  bucket: R2Bucket;
  changed: () => Promise<void>;
  sync: () => Promise<void>;
}): SpaceAttachmentFiles;
