/** Headers that describe the bytes as the origin sent them, and turn false once an adapter edits the body. */
export const REPRESENTATION_HEADERS = [
  'content-length',
  'content-digest',
  'repr-digest',
  'content-md5',
  'etag',
];

export interface BoundedRead {
  /** As read, never joined past the cap. */
  chunks: Uint8Array[];
  bytes: number;
  /** The unread remainder once the cap was passed; null when the whole body fit. */
  rest: ReadableStreamDefaultReader<Uint8Array> | null;
}

/** Holds at most `cap` bytes joined: the chunk that passes it is kept as it came, and the rest streams on. */
export async function readUpTo(body: ReadableStream<Uint8Array>, cap: number): Promise<BoundedRead> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { chunks, bytes, rest: null };

    chunks.push(value);
    bytes += value.byteLength;
    if (bytes > cap) return { chunks, bytes, rest: reader };
  }
}

/** The origin's bytes exactly as they came, then whatever was left unread. */
export function passThrough({ chunks, rest }: BoundedRead): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (rest === null) controller.close();
    },
    async pull(controller) {
      if (rest === null) return;

      const { done, value } = await rest.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return rest?.cancel(reason);
    },
  });
}

export function concat(chunks: Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }

  return out;
}
