import { Duplex } from 'node:stream';
import type { PlatformByteStream } from '@canopy/core-runtime';

export function duplexFromByteStream(stream: PlatformByteStream): Duplex {
  let reading = false;
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= stream.close().catch(() => undefined);
    return closing;
  };
  return new Duplex({
    read(): void {
      if (reading) return;
      reading = true;
      stream.read().then(
        (chunk) => {
          reading = false;
          if (chunk === null) {
            this.push(null);
            return;
          }
          this.push(Buffer.from(chunk));
        },
        (error: unknown) => {
          reading = false;
          this.destroy(error instanceof Error ? error : undefined);
        },
      );
    },
    write(chunk: Buffer, _encoding, callback): void {
      stream.write(new Uint8Array(chunk)).then(
        () => callback(),
        (error: unknown) =>
          callback(error instanceof Error ? error : new Error(String(error))),
      );
    },
    final(callback): void {
      void close().then(() => callback());
    },
    destroy(error, callback): void {
      void close().then(() => callback(error));
    },
  });
}
