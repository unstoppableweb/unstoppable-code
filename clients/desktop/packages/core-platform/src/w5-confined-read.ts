import { isUint8Array } from 'node:util/types';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  W5ConfinedFileRead,
  W5ConfinedFileReader,
  W5ConfinedFileReaderSource,
} from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import { loadConfinedRead } from './supervision/owned-child';

/*
 * Windows W5 capture reads (CAN-5202) through the owned-child addon's
 * `readConfinedFile`: the root handle must name the resolved root, and each
 * component opens relative to its parent's handle, refusing every reparse
 * point (packages/core-platform/native/owned-child/src/confined_read_win.c).
 * Bytes come only from a file handle with exactly one link on the root's
 * volume whose identity is unchanged across the read, so a hard link to a
 * file outside the root is `unsafe-path`. Anything unexpected from the addon
 * reads as `io`; an addon that does not load leaves the capture refused,
 * never a pathname-only fallback.
 */

type NativeRead = (
  root: string,
  components: readonly string[],
  maxBytes: number,
) => unknown;

const IO: W5ConfinedFileRead = Object.freeze({
  state: 'unreadable',
  reason: 'io',
});

/** The NT path limit, in UTF-16 units, as the addon bounds a request. */
const CONFINED_PATH_MAX_CHARS = 32_767;
/** The longest device prefix the addon adds: `\\?\UNC\` less `\\`. */
const CONFINED_PREFIX_CHARS = 6;
const CONFINED_NAME_MAX_CHARS = 255;
// eslint-disable-next-line no-control-regex -- control characters are refused
const CONFINED_NAME_FORBIDDEN = /[\u0000-\u001f\\/:*?"<>|]/;
// The base before any extension, less trailing spaces; ASCII case only, as the
// addon folds it.
const CONFINED_RESERVED_NAME =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$) *(?:\.|$)/i;

/**
 * One component the addon accepts (confined_read_win.c `cr_valid_name`): any
 * Win32 name, Unicode included, of 1-255 UTF-16 units, without a control
 * character, `\`, `/`, `:` (streams), wildcard syntax, a trailing dot or
 * space (so never `.` or `..`) or a reserved device name such as `CON` or
 * `nul.txt`.
 */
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

/**
 * Whether every component is one the addon accepts and the whole `\\?\` path
 * stays within the NT limit, as the addon checks; there is no component-count
 * limit beyond that. The root itself is the addon's to check.
 */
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

/**
 * The addon's read result as a typed one; anything unexpected, or bytes past
 * `maxBytes`, reads as `io`. Shared with `windows-confined-fs.ts`.
 */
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

/**
 * A reader over the addon's call; its errors and malformed results read as
 * `io`, as does a request the addon would refuse, without calling it.
 */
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

/**
 * The trusted host's Windows reader from the owned-child addon at
 * `nativePath`, loaded once on first use. Null off Windows, without a fully
 * qualified path, or when the addon does not load or lacks the call; a
 * failed load is not retried until the worker restarts.
 */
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
