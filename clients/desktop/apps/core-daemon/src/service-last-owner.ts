import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readPrivateFile, replacePrivateFile } from '@canopy/core-platform';
import type { PlatformSecureFileServices } from '@canopy/core-runtime';
import type { CanopyOwnerProcess } from '@canopy/core-runtime/node';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

export const SERVICE_LAST_OWNER_FILE = 'service-last-owner.json';
const MAX_BYTES = 4096;
const SAVE_LIMIT_MS = 2_000;

export type ServiceLastOwner =
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'process'; readonly process: CanopyOwnerProcess };

export interface ServiceLastOwnerFile {
  read(): Promise<ServiceLastOwner>;
  save(owner: CanopyOwnerProcess): Promise<void>;
}

function parse(bytes: Buffer): CanopyOwnerProcess | undefined {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const { version, pid, startIdentity } = value;
  return version === 1 &&
    typeof pid === 'number' &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    typeof startIdentity === 'string' &&
    startIdentity !== ''
    ? { pid, startIdentity }
    : undefined;
}

const serviceFiles = new Map<string, Pick<ServiceLastOwnerFile, 'read'>>();

export const serviceLastOwnerFileOf = (
  secureDataRoot: string,
): Pick<ServiceLastOwnerFile, 'read'> | undefined =>
  serviceFiles.get(secureDataRoot);

export function createServiceLastOwnerFile({
  secureDataRoot,
  secureFiles,
  onProblem,
  saveLimitMs = SAVE_LIMIT_MS,
}: {
  readonly secureDataRoot: string;
  readonly secureFiles: PlatformSecureFileServices;
  readonly onProblem: (reason: string) => void;
  readonly saveLimitMs?: number;
}): ServiceLastOwnerFile {
  const path = join(secureDataRoot, SERVICE_LAST_OWNER_FILE);
  let saving: Promise<void> = Promise.resolve();
  let claimedBy: CanopyOwnerProcess | undefined;
  const replace = async (owner: CanopyOwnerProcess): Promise<void> => {
    try {
      await mkdir(secureDataRoot, { recursive: true, mode: 0o700 });
      const { pid, startIdentity } = owner;
      const { kind } = await replacePrivateFile(
        path,
        Buffer.from(JSON.stringify({ version: 1, pid, startIdentity })),
        secureFiles,
      );
      if (kind !== 'replaced') onProblem(`save_${kind}`);
    } catch {
      onProblem('save_failed');
    }
  };
  const untilLimit = async (work: Promise<void>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        onProblem('save_slow');
        resolve();
      }, saveLimitMs);
    });
    try {
      await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  };
  const file: ServiceLastOwnerFile = {
    async read(): Promise<ServiceLastOwner> {
      if (claimedBy) return { kind: 'process', process: claimedBy };
      const read = await readPrivateFile(path, MAX_BYTES, secureFiles).catch(
        () => undefined,
      );
      if (read?.kind === 'absent') return { kind: 'none' };
      const saved = read?.kind === 'read' ? parse(read.bytes) : undefined;
      if (saved) return { kind: 'process', process: saved };
      onProblem('unreadable');
      return { kind: 'unknown' };
    },
    save(owner): Promise<void> {
      claimedBy = owner;
      saving = saving.then(() => replace(owner));
      return untilLimit(saving);
    },
  };
  serviceFiles.set(secureDataRoot, file);
  return file;
}
