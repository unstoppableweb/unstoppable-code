import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  documentGeneration,
  isPreferencesCopyCurrent,
} from '../../preferences/generation';
import { isErrnoException, isRecord } from '../../type-guards';

export interface ChatLearningFlagSource {
  isEnabled(): boolean;
  subscribe(listener: () => void): () => void;
}

let source: ChatLearningFlagSource | null = null;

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
const PREFERENCES_GENERATION_FILE_NAME = 'preferences.generation.json';

export interface ChatLearningPreferences {
  readonly localMemoryEnabled: boolean;
  readonly localMemoryLearnFromChats: boolean;
}

async function isLastGoodCopyCurrent(
  copy: unknown,
  parsedMain: unknown,
  readGeneration: () => Promise<string>,
): Promise<boolean> {
  const generation = isRecord(copy) ? documentGeneration(copy) : null;
  return (
    generation !== null &&
    (await isPreferencesCopyCurrent(
      { readText: readGeneration },
      generation,
      parsedMain,
    ))
  );
}

export async function readLatestSavedMemorySetting(
  dataRoot: string,
): Promise<boolean | null> {
  try {
    const saved = readPreferencesEnvelopeRecord(
      JSON.parse(await readFile(join(dataRoot, PREFERENCES_FILE_NAME), 'utf8')),
    );
    return saved === null ? null : saved.localMemoryEnabled !== false;
  } catch {
    return null;
  }
}

export async function readChatLearningPreferences(
  dataRoot: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
): Promise<ChatLearningPreferences> {
  let saved = false;
  let parsedMain: unknown;
  for (const name of [PREFERENCES_FILE_NAME, LAST_GOOD_PREFERENCES_FILE_NAME]) {
    let raw: string;
    try {
      raw = await read(join(dataRoot, name));
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') saved = true;
      continue;
    }
    saved = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (name === PREFERENCES_FILE_NAME) parsedMain = parsed;
    const record = readPreferencesEnvelopeRecord(parsed);
    if (!record) continue;
    if (
      name === LAST_GOOD_PREFERENCES_FILE_NAME &&
      !(await isLastGoodCopyCurrent(parsed, parsedMain, () =>
        read(join(dataRoot, PREFERENCES_GENERATION_FILE_NAME)),
      ))
    )
      continue;
    return {
      localMemoryEnabled:
        typeof record.localMemoryEnabled === 'boolean'
          ? record.localMemoryEnabled
          : true,
      localMemoryLearnFromChats: record.localMemoryLearnFromChats === true,
    };
  }
  return {
    localMemoryEnabled: !saved,
    localMemoryLearnFromChats: false,
  };
}
