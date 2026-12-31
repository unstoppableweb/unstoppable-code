import { readFile } from 'node:fs/promises';
import {
  createDefaultFileIndexingPreferences,
  type FileIndexingPreferences,
} from '@canopy/protocol/file-indexing';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import { normalizeFileIndexingPreferences } from './file-indexing';

const DIRECTORY_PRIMARY_PREFERENCES_FILE_NAME = 'preferences.json';
const DIRECTORY_LAST_GOOD_PREFERENCES_FILE_NAME = 'preferences.last-good.json';

export interface DirectoryReadPreferences {
  readonly fileIndexing: FileIndexingPreferences;
  readonly gitExecutablePath: string;
}

export interface DirectoryReadPreferenceSnapshot {
  readonly source: 'primary' | 'last-good' | 'defaults';
  readonly preferences: DirectoryReadPreferences;
}

export interface DirectoryReadPreferenceSource {
  read(
    this: void,
    signal: AbortSignal,
  ): Promise<DirectoryReadPreferenceSnapshot>;
}

export interface DirectoryReadPreferenceSourceOptions {
  readonly canonicalDataRoot: string;
  readonly paths: {
    join(this: void, ...parts: string[]): string;
    isAbsolute(this: void, value: string): boolean;
  };
  readonly readFile?: (
    this: void,
    absolutePath: string,
    signal: AbortSignal,
  ) => Promise<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readUtf8File(
  absolutePath: string,
  signal: AbortSignal,
): Promise<string> {
  return readFile(absolutePath, { encoding: 'utf8', signal });
}

function isAbortError(error: unknown): boolean {
  return isRecord(error) && error.name === 'AbortError';
}

function createDefaultDirectoryReadPreferences(): DirectoryReadPreferences {
  return {
    fileIndexing: createDefaultFileIndexingPreferences(),
    gitExecutablePath: '',
  };
}

export function readDesktopPreferencesRecord(
  raw: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return readPreferencesEnvelopeRecord(parsed);
}

function selectPreferencesEnvelope(
  raw: string,
): DirectoryReadPreferences | null {
  const preferences = readDesktopPreferencesRecord(raw);
  if (!preferences) {
    return null;
  }
  const { fileIndexing, gitExecutablePath } = preferences;
  return {
    fileIndexing: normalizeFileIndexingPreferences(fileIndexing),
    gitExecutablePath:
      typeof gitExecutablePath === 'string' ? gitExecutablePath : '',
  };
}

export function createDirectoryReadPreferenceSource(
  options: DirectoryReadPreferenceSourceOptions,
): DirectoryReadPreferenceSource {
  const { canonicalDataRoot, paths } = options;
  if (!canonicalDataRoot || !paths.isAbsolute(canonicalDataRoot)) {
    throw new TypeError(
      'Directory preferences require an absolute canonical data root.',
    );
  }
  const readText = options.readFile ?? readUtf8File;
  const primaryPath = paths.join(
    canonicalDataRoot,
    DIRECTORY_PRIMARY_PREFERENCES_FILE_NAME,
  );
  const lastGoodPath = paths.join(
    canonicalDataRoot,
    DIRECTORY_LAST_GOOD_PREFERENCES_FILE_NAME,
  );

  const readCandidate = async (
    absolutePath: string,
    signal: AbortSignal,
  ): Promise<DirectoryReadPreferences | null> => {
    signal.throwIfAborted();
    let raw: string;
    try {
      raw = await readText(absolutePath, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (isAbortError(error)) {
        throw error;
      }
      return null;
    }
    signal.throwIfAborted();
    return selectPreferencesEnvelope(raw);
  };

  return {
    async read(signal): Promise<DirectoryReadPreferenceSnapshot> {
      const primary = await readCandidate(primaryPath, signal);
      signal.throwIfAborted();
      if (primary) {
        return { source: 'primary', preferences: primary };
      }
      const lastGood = await readCandidate(lastGoodPath, signal);
      signal.throwIfAborted();
      if (lastGood) {
        return { source: 'last-good', preferences: lastGood };
      }
      return {
        source: 'defaults',
        preferences: createDefaultDirectoryReadPreferences(),
      };
    },
  };
}
