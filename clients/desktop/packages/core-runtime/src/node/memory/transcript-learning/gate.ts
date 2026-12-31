import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';

export interface ChatLearningFlagSource {
  isEnabled(): boolean;
  subscribe(listener: () => void): () => void;
}

let source: ChatLearningFlagSource | null = null;

/** The startup composition supplies the host; generic consumers never load it. */
export function installChatLearningFlagSource(
  next: ChatLearningFlagSource,
): void {
  source = next;
}

export function isChatLearningFlagEnabled(): boolean {
  try {
    return source?.isEnabled() ?? false;
  } catch {
    return false;
  }
}

export function onChatLearningFlagChanged(listener: () => void): () => void {
  return source?.subscribe(listener) ?? ((): void => {});
}

const PREFERENCES_FILE_NAME = 'preferences.json';
const LAST_GOOD_PREFERENCES_FILE_NAME = 'preferences.last-good.json';

export interface ChatLearningPreferences {
  readonly localMemoryEnabled: boolean;
  readonly localMemoryLearnFromChats: boolean;
}

/**
 * Reads `localMemoryEnabled` (default `true`) and `localMemoryLearnFromChats`
 * (default `false`) from `preferences.json` or `preferences.last-good.json`
 * under `dataRoot`, matching Electron main's preference normalization.
 */
export async function readChatLearningPreferences(
  dataRoot: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
): Promise<ChatLearningPreferences> {
  for (const name of [PREFERENCES_FILE_NAME, LAST_GOOD_PREFERENCES_FILE_NAME]) {
    let raw: string;
    try {
      raw = await read(join(dataRoot, name));
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const record = readPreferencesEnvelopeRecord(parsed);
    if (!record) continue;
    return {
      localMemoryEnabled:
        typeof record.localMemoryEnabled === 'boolean'
          ? record.localMemoryEnabled
          : true,
      localMemoryLearnFromChats: record.localMemoryLearnFromChats === true,
    };
  }
  return {
    localMemoryEnabled: true,
    localMemoryLearnFromChats: false,
  };
}
