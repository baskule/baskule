import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname } from "node:path";

export interface PiSessionFiles {
  read(path: string): Promise<Uint8Array | undefined>;
  write(path: string, bytes: Uint8Array, exclusive?: boolean): Promise<void>;
  append(path: string, bytes: Uint8Array): Promise<void>;
}

type Descriptor = { path: string; offset: number; writes?: { chunks: string[]; exclusive: boolean } };

export class SessionFiles {
  private readonly files = new Map<string, string>();
  private readonly directories = new Set<string>();
  private readonly descriptors = new Map<number, Descriptor>();
  private nextDescriptor = 0;
  private pending = Promise.resolve();

  constructor(private readonly store: PiSessionFiles, private readonly root: string) {}

  private check(path: string) {
    if (!path.startsWith(this.root + "/") || path.split("/").includes("..")) {
      throw new Error("Pi session path is outside its space");
    }
  }

  async load(path: string) {
    this.check(path);
    await this.pending;
    const bytes = await this.store.read(path);
    if (bytes) this.files.set(path, Buffer.from(bytes).toString("utf8"));
    else this.files.delete(path);
  }

  private persist(write: () => Promise<void>) {
    this.pending = this.pending.then(write);
    void this.pending.catch(() => {});
  }

  flush() { return this.pending; }

  existsSync(path: string) { return this.files.has(path) || this.directories.has(path); }
  mkdirSync(path: string) { this.check(path); this.directories.add(path); }
  readdirSync(path: string) {
    return [...this.files.keys()].filter(file => dirname(file) === path).map(file => basename(file));
  }
  statSync(path: string) {
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`No Pi session at ${path}`);
    return { size: Buffer.byteLength(content), mtimeMs: 0 };
  }
  openSync(path: string, flags: string) {
    this.check(path);
    if (flags === "r" && !this.files.has(path)) throw new Error(`No Pi session at ${path}`);
    if (flags === "wx" && this.files.has(path)) throw new Error(`Pi session already exists at ${path}`);
    const fd = ++this.nextDescriptor;
    this.descriptors.set(fd, { path, offset: 0, ...(flags === "r" ? {} : { writes: { chunks: [], exclusive: flags === "wx" } }) });
    return fd;
  }
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null) {
    const descriptor = this.descriptor(fd);
    const start = position ?? descriptor.offset;
    const count = Buffer.from(this.files.get(descriptor.path) ?? "")
      .subarray(start, start + length).copy(buffer, offset);
    if (position === null) descriptor.offset += count;
    return count;
  }
  writeFileSync(fd: number, text: string) {
    const writes = this.descriptor(fd).writes;
    if (!writes) throw new Error("Pi session descriptor is read-only");
    writes.chunks.push(text);
  }
  closeSync(fd: number) {
    const { path, writes } = this.descriptor(fd);
    this.descriptors.delete(fd);
    if (writes) {
      const content = writes.chunks.join("");
      this.files.set(path, content);
      this.persist(() => this.store.write(path, Buffer.from(content), writes.exclusive));
    }
  }
  appendFileSync(path: string, text: string) {
    this.check(path);
    this.files.set(path, (this.files.get(path) ?? "") + text);
    this.persist(() => this.store.append(path, Buffer.from(text)));
  }
  private descriptor(fd: number) {
    const descriptor = this.descriptors.get(fd);
    if (!descriptor) throw new Error("Invalid Pi session descriptor");
    return descriptor;
  }
}

const context = new AsyncLocalStorage<SessionFiles>();

export const withSessionFiles = <A>(files: SessionFiles, run: () => A): A => context.run(files, run);
export const sessionFiles = (): SessionFiles => {
  const files = context.getStore();
  if (!files) throw new Error("Pi session files require an active process");
  return files;
};
