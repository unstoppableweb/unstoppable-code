import { isUint8Array } from 'node:util/types';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  W5ConfinedFileRead,
  W5ConfinedFileReader,
  W5ConfinedFileReaderSource,
} from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import { loadConfinedRead } from './supervision/owned-child';

type NativeRead = (
  root: string,
  components: readonly string[],
  maxBytes: number,
) => unknown;

const IO: W5ConfinedFileRead = Object.freeze({
  state: 'unreadable',
  reason: 'io',
});

const CONFINED_PATH_MAX_CHARS = 32_767;
const CONFINED_PREFIX_CHARS = 6;
const CONFINED_NAME_MAX_CHARS = 255;
// eslint-disable-next-line no-control-regex -- control characters are refused
const CONFINED_NAME_FORBIDDEN = /[\u0000-\u001f\\/:*?"<>|]/;
const CONFINED_RESERVED_NAME =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$) *(?:\.|$)/i;

export function isConfinedComponent(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= CONFINED_NAME_MAX_CHARS &&
    !CONFINED_NAME_FORBIDDEN.test(name) &&
    !name.endsWith('.') &&
    !name.endsWith(' ') &&
    !CONFINED_RESERVED_NAME.test(name)
  );
}

export function isConfinedRequest(
  root: unknown,
  components: readonly unknown[],
): components is readonly string[] {
  if (typeof root !== 'string') return false;
  let chars = CONFINED_PREFIX_CHARS + root.length;
  for (const name of components) {
    if (!isConfinedComponent(name)) return false;
    chars += name.length + 1;
    if (chars >= CONFINED_PATH_MAX_CHARS) return false;
  }
  return true;
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

export function parseW5ConfinedRead(
  value: unknown,
  maxBytes: number,
): W5ConfinedFileRead {
  const state = field(value, 'state');
  switch (state) {
    case 'present': {
      const bytes = field(value, 'bytes');
      return isUint8Array(bytes) && bytes.byteLength <= maxBytes
        ? { state, bytes }
        : IO;
    }
    case 'absent':
    case 'too-large':
    case 'root-unavailable':
    case 'root-changed':
      return { state };
    case 'unreadable': {
      const reason = field(value, 'reason');
      return reason === 'unsafe-path' ||
        reason === 'not-file' ||
        reason === 'io'
        ? { state, reason }
        : IO;
    }
    default:
      return IO;
  }
}

export function createW5ConfinedFileReader(
  read: NativeRead,
): W5ConfinedFileReader {
  return {
    read: (root, components, maxBytes): Promise<W5ConfinedFileRead> => {
      try {
        if (components.length === 0 || !isConfinedRequest(root, components))
          return Promise.resolve(IO);
        return Promise.resolve(
          parseW5ConfinedRead(read(root, [...components], maxBytes), maxBytes),
        );
      } catch {
        return Promise.resolve(IO);
      }
    },
  };
}

function load(
  os: PlatformOperatingSystem | null,
  nativePath: string | undefined,
): W5ConfinedFileReader | null {
  if (os !== 'win32' || nativePath === undefined) return null;
  try {
    return createW5ConfinedFileReader(loadConfinedRead(os, nativePath));
  } catch {
    return null;
  }
}

export function windowsW5ConfinedFileReader(
  os: PlatformOperatingSystem | null,
  nativePath: string | undefined,
): W5ConfinedFileReaderSource {
  let loaded: W5ConfinedFileReader | null | undefined;
  return (): W5ConfinedFileReader | null => {
    if (loaded === undefined) loaded = load(os, nativePath);
    return loaded;
  };
}
