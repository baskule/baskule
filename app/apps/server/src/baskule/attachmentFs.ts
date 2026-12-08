export interface AttachmentFsSync {
  existsSync(path: string): boolean;
  readdirSync(path: string): Array<string>;
  statSync(path: string): { readonly mtimeMs: number };
  unlinkSync(path: string): void;
  writeUpload?(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void>;
}
