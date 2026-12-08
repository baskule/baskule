// @effect-diagnostics globalDate:off globalRandom:off -- Native workerd storage boundary.
export interface AttachmentBucket {
  get(
    key: string,
    options?: { range: { offset: number; length?: number } },
  ): Promise<{ body: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array | ReadableStream<Uint8Array>): Promise<unknown>;
  list(options: { prefix: string; cursor?: string; include: [] }): Promise<
    {
      objects: ReadonlyArray<{ key: string }>;
    } & ({ truncated: false } | { truncated: true; cursor: string })
  >;
  delete(keys: string[]): Promise<void>;
}

declare const FixedLengthStream: new (length: number) => TransformStream<Uint8Array, Uint8Array>;

export async function* listAttachmentPages(bucket: AttachmentBucket, prefix: string) {
  let page = await bucket.list({ prefix, include: [] });
  for (;;) {
    yield page.objects.map(({ key }) => key);
    if (!page.truncated) return;
    page = await bucket.list({ prefix, cursor: page.cursor, include: [] });
  }
}

export const attachmentObjectPrefix = (spaceId: string) => `${encodeURIComponent(spaceId)}/`;

export async function putAttachmentStream(
  bucket: AttachmentBucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  size: number,
) {
  const { readable, writable } = new FixedLengthStream(size);
  const abort = new AbortController();
  const pumping = body.pipeTo(writable, { signal: abort.signal });
  const storing = bucket.put(key, readable);
  try {
    await Promise.all([storing, pumping]);
  } catch (error) {
    abort.abort(error);
    if (!readable.locked) await readable.cancel(error).catch(() => {});
    await Promise.allSettled([storing, pumping]);
    throw error;
  }
}
