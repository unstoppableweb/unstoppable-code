import type { Stream } from '@agentclientprotocol/sdk/unstable';
import { AcpClientError } from './errors';
import { loadAcpSdk } from './sdk';
import {
  isLegacyFilePlanUpdate,
  isPromptSuggestionsUpdate,
  isValidAcpSessionUpdate,
  promptSuggestionsSessionId,
} from './session-update-validation';
import type { AcpTransport } from './types';

const ACP_UPDATE_HIGH_WATER_BYTES = 64 * 1024;
const ACP_UPDATE_LOW_WATER_BYTES = 32 * 1024;

export class AcpUpdatePressure {
  private chargedBytes = 0;
  private readonly pending: Array<() => void> = [];
  private waiter:
    | { resolve: () => void; reject: (error: AcpClientError) => void }
    | undefined;
  private closed = false;

  async admit(frameBytes: number): Promise<void> {
    while (
      this.chargedBytes > 0 &&
      this.chargedBytes + frameBytes > ACP_UPDATE_HIGH_WATER_BYTES
    ) {
      if (this.closed)
        throw new AcpClientError('closed', 'ACP connection closed');
      await new Promise<void>((resolve, reject) => {
        this.waiter = { resolve, reject };
      });
    }
    if (this.closed)
      throw new AcpClientError('closed', 'ACP connection closed');
    this.chargedBytes += frameBytes;
    let released = false;
    this.pending.push(() => {
      if (released) return;
      released = true;
      this.chargedBytes -= frameBytes;
      if (this.chargedBytes <= ACP_UPDATE_LOW_WATER_BYTES) {
        const waiter = this.waiter;
        this.waiter = undefined;
        waiter?.resolve();
      }
    });
  }

  take(): () => void {
    return this.pending.shift() ?? ((): void => undefined);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.reject(new AcpClientError('closed', 'ACP connection closed'));
    for (const release of this.pending.splice(0)) release();
  }
}

export function createAcpStream(
  transport: AcpTransport,
  maxMessageBytes: number,
  onFailure: (error: AcpClientError) => void,
  updatePressure?: AcpUpdatePressure,
  onPromptSuggestionsArrival?: (sessionId: string) => void,
): Stream {
  const reader = transport.input.getReader();
  const input = new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      try {
        const result = await reader.read();
        if (result.done) {
          reader.releaseLock();
          controller.close();
        } else controller.enqueue(result.value);
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason): Promise<void> {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
  const output = new WritableStream<Uint8Array>({
    async write(chunk): Promise<void> {
      const writer = transport.output.getWriter();
      try {
        await writer.write(chunk);
      } finally {
        writer.releaseLock();
      }
    },
  });
  let buffer = Buffer.allocUnsafe(Math.min(4096, maxMessageBytes));
  let size = 0;
  let framing = false;
  const fail = (message: string): never => {
    const error = new AcpClientError('protocol', message);
    if (!framing) onFailure(error);
    throw error;
  };
  const append = (part: Uint8Array): void => {
    const nextSize = size + part.byteLength;
    if (nextSize > maxMessageBytes) fail('ACP message exceeds the size limit');
    if (nextSize > buffer.byteLength) {
      const grown = Buffer.allocUnsafe(
        Math.min(maxMessageBytes, Math.max(nextSize, buffer.byteLength * 2)),
      );
      buffer.copy(grown, 0, 0, size);
      buffer = grown;
    }
    buffer.set(part, size);
    size = nextSize;
  };
  const guard = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller): Promise<void> {
      const frames: Array<{ line: Buffer; isUpdate: boolean }> = [];
      let fatal: AcpClientError | undefined;
      let start = 0;
      framing = true;
      try {
        for (;;) {
          const newline = chunk.indexOf(10, start);
          if (newline === -1) break;
          let line: Buffer;
          if (size === 0) {
            const length = newline + 1 - start;
            if (length > maxMessageBytes)
              fail('ACP message exceeds the size limit');
            line = Buffer.from(chunk.buffer, chunk.byteOffset + start, length);
          } else {
            append(chunk.subarray(start, newline + 1));
            line = Buffer.from(buffer.subarray(0, size));
            size = 0;
          }
          start = newline + 1;
          const text = line.toString('utf8');
          let isUpdate = false;
          let isNotification = false;
          let updateParams: unknown;
          if (text.trim()) {
            try {
              const value: unknown = JSON.parse(text);
              if (
                typeof value !== 'object' ||
                value === null ||
                Array.isArray(value) ||
                !('jsonrpc' in value) ||
                value.jsonrpc !== '2.0' ||
                ('id' in value &&
                  value.id !== null &&
                  typeof value.id !== 'string' &&
                  typeof value.id !== 'number') ||
                ('method' in value
                  ? typeof value.method !== 'string'
                  : !('id' in value) || 'result' in value === 'error' in value)
              ) {
                throw new Error('Invalid envelope');
              }
              isUpdate = 'method' in value && value.method === 'session/update';
              isNotification = !('id' in value);
              if (isUpdate)
                updateParams = 'params' in value ? value.params : undefined;
            } catch {
              fail('Invalid ACP JSON-RPC frame');
            }
          }
          if (isUpdate) {
            if (isLegacyFilePlanUpdate(updateParams)) continue;
            if (!isValidAcpSessionUpdate(updateParams)) {
              if (isPromptSuggestionsUpdate(updateParams)) continue;
              fail('Unsupported or invalid ACP session update');
            }
            if (isNotification && isPromptSuggestionsUpdate(updateParams))
              onPromptSuggestionsArrival?.(
                promptSuggestionsSessionId(updateParams),
              );
          }
          frames.push({ line, isUpdate: isUpdate && isNotification });
        }
        if (start < chunk.byteLength) append(chunk.subarray(start));
      } catch (error) {
        if (!(error instanceof AcpClientError)) throw error;
        fatal = error;
      } finally {
        framing = false;
      }
      for (const { line, isUpdate } of frames) {
        if (isUpdate) await updatePressure?.admit(line.byteLength);
        controller.enqueue(line);
      }
      if (fatal) {
        onFailure(fatal);
        throw fatal;
      }
    },
    flush(): void {
      if (size > 0) {
        fail('Incomplete ACP frame at disconnect');
      }
    },
  });
  return loadAcpSdk().ndJsonStream(output, input.pipeThrough(guard), {
    maxMessageBytes,
  });
}
