import { isRecord } from '../w5/commit-log/is-record';
import type { PreferencesDocument } from './document';

export interface ConsentJournal<K extends string> {
  read(): Promise<readonly K[]>;
  write(denied: readonly K[]): Promise<void>;
  deny(denied: readonly K[]): void;
}

function deniedKeys<K extends string>(
  usageDataKeys: readonly K[],
  usage: unknown,
): K[] {
  return usageDataKeys.filter((key) => isRecord(usage) && usage[key] === false);
}

export async function recordUsageDataRevocations<K extends string>(
  journal: ConsentJournal<K>,
  usageDataKeys: readonly K[],
  usage: unknown,
): Promise<readonly K[]> {
  const denied = deniedKeys(usageDataKeys, usage);
  const prior = await journal.read();
  const pending = [...new Set([...prior, ...denied])];
  if (pending.length) {
    journal.deny(pending);
    if (denied.some((key) => !prior.includes(key)))
      await journal.write(pending);
  }
  return pending;
}

function parseDocument(
  text: string,
): Record<string, unknown> & { preferences: Record<string, unknown> } {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !isRecord(parsed.preferences))
    throw new Error('Invalid preferences consent document');
  return { ...parsed, preferences: parsed.preferences };
}

export function withUsageDataConsentJournal<K extends string>(
  document: PreferencesDocument,
  journal: ConsentJournal<K>,
  usageDataKeys: readonly K[],
): PreferencesDocument {
  return {
    ...document,
    async readText(slot): Promise<string> {
      const text = await document
        .readText(slot)
        .catch(async (error: unknown): Promise<string> => {
          if (
            slot === 'primary' &&
            isRecord(error) &&
            error.code === 'ENOENT' &&
            (await journal.read()).length &&
            !(await document.exists('lastGood'))
          )
            throw new Error(
              'Preferences missing while usage-data revocations remain',
            );
          throw error;
        });
      if (slot === 'generation') return text;
      const denied = await journal.read();
      if (!denied.length) return text;
      let parsed: ReturnType<typeof parseDocument>;
      try {
        parsed = parseDocument(text);
      } catch {
        return text;
      }
      const preferences = parsed.preferences;
      parsed.preferences = {
        ...preferences,
        usageData: {
          ...(isRecord(preferences.usageData) ? preferences.usageData : {}),
          ...Object.fromEntries(denied.map((key) => [key, false])),
        },
      };
      return JSON.stringify(parsed);
    },
    async install(slot, content): Promise<void> {
      if (slot !== 'primary') return document.install(slot, content);
      const preferences = parseDocument(content).preferences;
      const denied = deniedKeys(usageDataKeys, preferences.usageData);
      const pending = await recordUsageDataRevocations(
        journal,
        usageDataKeys,
        preferences.usageData,
      );
      await document.install(slot, content);
      if (pending.some((key) => !denied.includes(key)))
        await journal.write(denied);
    },
  };
}
