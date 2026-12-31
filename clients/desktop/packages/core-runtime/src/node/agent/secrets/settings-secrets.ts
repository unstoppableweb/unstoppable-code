import { addSecretToGroups } from './secret-files';

export interface SettingsSecrets {
  readonly keep: (values: Readonly<Record<string, string>>) => void;
  readonly values: () => Array<Record<string, string>>;
}

const SHORTEST_HIDDEN_VALUE = 6;
const LONGEST_NAME = 64;
const KEPT_MS = 7 * 24 * 60 * 60_000;

const shownName = (name: string): string =>
  name.toUpperCase().slice(0, LONGEST_NAME);

export function createSettingsSecrets(
  now: () => number = Date.now,
): SettingsSecrets {
  const kept = new Map<
    string,
    { readonly name: string; readonly value: string; readonly until: number }
  >();
  return {
    keep: (values) => {
      for (const [key, value] of Object.entries(values)) {
        if (value.length < SHORTEST_HIDDEN_VALUE) continue;
        const name = shownName(key);
        const until = now() + KEPT_MS;
        kept.set(JSON.stringify([name, value]), { name, value, until });
      }
    },
    values: () => {
      const groups: Array<Record<string, string>> = [];
      for (const [key, { name, value, until }] of kept)
        if (until <= now()) kept.delete(key);
        else addSecretToGroups(groups, name, value);
      return groups;
    },
  };
}
