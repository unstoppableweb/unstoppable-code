import { getObjectStore } from '@/lib/object-storage';

/**
 * Minimal server-side read/write/delete for private objects in the quarantine
 * store (CAN-7960: through the object storage port). Unlike the signed-URL
 * flows in `gcs-storage.ts`, bytes pass through the web process; callers must
 * already have bounded them (≤ 10 MiB for chat attachments) with
 * `readRequestBodyWithLimit`.
 */

function hasCode(error: unknown, code: number): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/**
 * Writes the object. With `ifAbsent` it is written only if absent, and with
 * `ifGeneration` only over that generation; otherwise it answers false,
 * writing nothing.
 */
export async function writePrivateObject(input: {
  filePath: string;
  bytes: Uint8Array;
  contentType: string;
  ifAbsent?: boolean;
  ifGeneration?: string;
}): Promise<boolean> {
  const conditional =
    input.ifAbsent === true || input.ifGeneration !== undefined;
  const store = await getObjectStore('private');
  try {
    await store.put(input.filePath, input.bytes, {
      contentType: input.contentType,
      ...(input.ifAbsent === true
        ? { ifAbsent: true }
        : input.ifGeneration === undefined
          ? {}
          : { ifVersion: input.ifGeneration }),
    });
  } catch (error) {
    if (conditional && hasCode(error, 412)) return false;
    throw error;
  }
  return true;
}

export async function readPrivateObject(filePath: string): Promise<Buffer> {
  return (await getObjectStore('private')).get(filePath);
}

/** Streams a private object and stops the storage read when its request aborts. */
export async function streamPrivateObject(
  filePath: string,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const source = await (
    await getObjectStore('private')
  ).createReadStream(filePath);
  const abort = (): void => {
    source.destroy();
  };
  const removeAbortListener = (): void =>
    signal?.removeEventListener('abort', abort);

  if (signal?.aborted === true) {
    abort();
  } else {
    signal?.addEventListener('abort', abort, { once: true });
  }
  source.once('close', removeAbortListener);
  source.once('end', removeAbortListener);
  source.once('error', removeAbortListener);
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done === true) {
          controller.close();
          return;
        }
        const chunk: unknown = next.value;
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('Private object stream returned non-binary data');
        }
        controller.enqueue(chunk);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      source.destroy();
    },
  });
}

/** The private objects under `prefix`, with when each was written, its size and its generation. */
export async function listPrivateObjects(
  prefix: string,
): Promise<
  { name: string; createdAt: Date; sizeBytes: number; generation: string }[]
> {
  const objects = await (await getObjectStore('private')).list(prefix);
  return objects.map((object) => ({
    name: object.key,
    createdAt: object.createdAt ?? new Date(),
    sizeBytes: Number.isFinite(object.sizeBytes) ? object.sizeBytes : 0,
    generation: object.version,
  }));
}

/**
 * Deletes the object; a missing object is treated as already deleted. With
 * `ifGeneration`, only that generation is deleted: a newer one is left.
 */
export async function deletePrivateObject(
  filePath: string,
  ifGeneration?: string,
): Promise<void> {
  const store = await getObjectStore('private');
  try {
    await store.delete(
      filePath,
      ifGeneration === undefined ? {} : { ifVersion: ifGeneration },
    );
  } catch (error) {
    if (hasCode(error, 404)) return;
    if (ifGeneration !== undefined && hasCode(error, 412)) return;
    throw error;
  }
}
