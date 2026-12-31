import type {
  ConfinedWindowReader,
  ConfinedWindowResult,
} from '@canopy/core-runtime/node/bounded-file-reader';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  W5ConfinedFileRead,
  W5ConfinedFileReader,
  W5ConfinedFileReaderSource,
} from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import {
  loadConfinedFs,
  type ConfinedFsCalls,
} from './supervision/owned-child';
import { isConfinedRequest, parseW5ConfinedRead } from './w5-confined-read';

export const CONFINED_LIST_MAX_ENTRIES = 65_536;

export type ConfinedEntryKind = 'file' | 'directory' | 'reparse';

export interface ConfinedDirectoryEntry {
  readonly name: string;
  readonly kind: ConfinedEntryKind;
  readonly size: number;
}

export type ConfinedDirectoryListing =
  | {
      readonly state: 'listed';
      readonly entries: readonly ConfinedDirectoryEntry[];
      readonly truncated: boolean;
    }
  | {
      readonly state: 'absent' | 'root-unavailable' | 'root-changed';
    }
  | {
      readonly state: 'unreadable';
      readonly reason: 'unsafe-path' | 'not-directory' | 'io';
    }
  | { readonly state: 'unavailable' };

export type ConfinedFileRead =
  | W5ConfinedFileRead
  | { readonly state: 'unavailable' };

export interface WindowsConfinedFs extends ConfinedWindowReader {
  readonly available: boolean;
  listDirectory(
    root: string,
    components: readonly string[],
    limit: number,
  ): Promise<ConfinedDirectoryListing>;
  readFile(
    root: string,
    components: readonly string[],
    maxBytes: number,
  ): Promise<ConfinedFileRead>;
}

const LIST_IO: ConfinedDirectoryListing = Object.freeze({
  state: 'unreadable',
  reason: 'io',
});
const READ_IO: ConfinedFileRead = Object.freeze({
  state: 'unreadable',
  reason: 'io',
});
const UNAVAILABLE = Object.freeze({ state: 'unavailable' } as const);

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

const isKind = (value: unknown): value is ConfinedEntryKind =>
  value === 'file' || value === 'directory' || value === 'reparse';

function parseEntry(value: unknown): ConfinedDirectoryEntry | null {
  const name = field(value, 'name');
  const kind = field(value, 'kind');
  const size = field(value, 'size');
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 255 ||
    name === '.' ||
    name === '..' ||
    /[\\/\0]/.test(name) ||
    !isKind(kind) ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    return null;
  return { name, kind, size };
}

const isIdentity = (value: unknown): value is Buffer =>
  Buffer.isBuffer(value) && value.length > 0;

function parseListing(
  value: unknown,
  limit: number,
  root: boolean,
): ConfinedDirectoryListing {
  const state = field(value, 'state');
  switch (state) {
    case 'listed': {
      const raw = field(value, 'entries');
      const truncated = field(value, 'truncated');
      const identity = field(value, 'identity');
      const bound = field(value, 'boundIdentity');
      if (
        !Array.isArray(raw) ||
        raw.length > limit ||
        typeof truncated !== 'boolean' ||
        !isIdentity(identity) ||
        !isIdentity(bound)
      )
        return LIST_IO;
      if (!identity.equals(bound))
        return root
          ? { state: 'root-changed' }
          : { state: 'unreadable', reason: 'unsafe-path' };
      const entries: ConfinedDirectoryEntry[] = [];
      const items: readonly unknown[] = raw;
      for (const item of items) {
        const entry = parseEntry(item);
        if (entry === null) return LIST_IO;
        entries.push(entry);
      }
      return { state, entries, truncated };
    }
    case 'absent':
    case 'root-unavailable':
    case 'root-changed':
      return { state };
    case 'unreadable': {
      const reason = field(value, 'reason');
      return reason === 'unsafe-path' ||
        reason === 'not-directory' ||
        reason === 'io'
        ? { state, reason }
        : LIST_IO;
    }
    default:
      return LIST_IO;
  }
}

export function createWindowsConfinedFs(
  calls: ConfinedFsCalls | null,
): WindowsConfinedFs {
  if (calls === null)
    return {
      available: false,
      readWindow: () => Promise.resolve(UNAVAILABLE),
      listDirectory: (): Promise<ConfinedDirectoryListing> =>
        Promise.resolve(UNAVAILABLE),
      readFile: (): Promise<ConfinedFileRead> => Promise.resolve(UNAVAILABLE),
    };
  return {
    available: true,
    readWindow: async (
      root,
      components,
      maxBytes,
      mode,
    ): Promise<ConfinedWindowResult> => {
      if (!calls.window) return UNAVAILABLE;
      try {
        if (!components.length || !isConfinedRequest(root, components))
          return { state: 'unreadable', reason: 'unsafe-path' };
        const raw = await calls.window(
          root,
          [...components],
          maxBytes,
          { full: 0, head: 1, tail: 2 }[mode],
        );
        const result = parseW5ConfinedRead(raw, maxBytes);
        if (result.state !== 'present') return result;
        const truncated = field(raw, 'truncated');
        const stamp = field(raw, 'revision');
        const fileSize = field(raw, 'fileSize');
        if (
          Buffer.isBuffer(stamp) &&
          stamp.length > 0 &&
          typeof fileSize === 'number' &&
          Number.isSafeInteger(fileSize) &&
          fileSize >= result.bytes.byteLength &&
          truncated === fileSize > result.bytes.byteLength &&
          typeof truncated === 'boolean' &&
          (!truncated ||
            (mode !== 'full' && result.bytes.byteLength === maxBytes))
        )
          return {
            ...result,
            truncated,
            fileSize,
            revision: stamp.toString('hex'),
          };
      } catch {}
      return { state: 'unreadable', reason: 'io' };
    },
    listDirectory: (root, components, limit) =>
      Promise.resolve()
        .then(() => isConfinedRequest(root, components))
        .then((valid) =>
          valid
            ? calls
                .list(root, [...components], limit)
                .then((value) =>
                  parseListing(value, limit, components.length === 0),
                )
            : LIST_IO,
        )
        .catch(() => LIST_IO),
    readFile: (root, components, maxBytes) =>
      Promise.resolve()
        .then(
          () => components.length > 0 && isConfinedRequest(root, components),
        )
        .then((valid) =>
          valid
            ? calls
                .read(root, [...components], maxBytes)
                .then((value): ConfinedFileRead =>
                  parseW5ConfinedRead(value, maxBytes),
                )
            : READ_IO,
        )
        .catch((): ConfinedFileRead => READ_IO),
  };
}

function load(
  os: PlatformOperatingSystem | null,
  nativePath: string | undefined,
): ConfinedFsCalls | null {
  if (os !== 'win32' || nativePath === undefined) return null;
  try {
    return loadConfinedFs(os, nativePath);
  } catch {
    return null;
  }
}

export function windowsConfinedFs(
  os: PlatformOperatingSystem | null,
  nativePath: string | undefined,
): () => WindowsConfinedFs {
  let loaded: WindowsConfinedFs | undefined;
  return (): WindowsConfinedFs =>
    (loaded ??= createWindowsConfinedFs(load(os, nativePath)));
}

const W5_READ_IO: W5ConfinedFileRead = Object.freeze({
  state: 'unreadable',
  reason: 'io',
});

export function asyncW5ConfinedFileReader(
  confinedFs: () => WindowsConfinedFs,
): W5ConfinedFileReaderSource {
  let reader: W5ConfinedFileReader | undefined;
  return (): W5ConfinedFileReader | null => {
    const fs = confinedFs();
    if (!fs.available) return null;
    return (reader ??= {
      read: (root, components, maxBytes): Promise<W5ConfinedFileRead> =>
        fs
          .readFile(root, components, maxBytes)
          .then((read): W5ConfinedFileRead =>
            read.state === 'unavailable' ? W5_READ_IO : read,
          ),
    });
  };
}
