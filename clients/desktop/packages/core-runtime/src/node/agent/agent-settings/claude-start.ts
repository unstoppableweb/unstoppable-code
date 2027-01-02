import type {
  AgentSettingsChange,
  AgentSettingsCheck,
  AgentSettingsNotes,
} from './index';
import type { AgentSettingsRules } from './read-settings';
import { isPathInside } from '../../path-safety';
import { isRecord } from '../../type-guards';

const PROJECT_SOURCES: readonly string[] = ['project', 'local'];
const READ_MEMORY_OF_ADDED_FOLDERS =
  'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD';

const HOOK_TIMEOUT_S = 60;
const MAX_LISTED_FILES = 200;

export const CLAUDE_SETTINGS_CHANGED =
  "This project's agent settings changed, and nobody has agreed to the change yet.";

export const onOneLine = (text: string): string =>
  text.replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

export interface ClaudeStartOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly settingSources?: readonly string[];
  readonly additionalDirectories?: readonly string[];
  readonly settings?: unknown;
  readonly hooks?: object;
}

export interface WithheldAgentSettings {
  readonly changes: readonly AgentSettingsChange[];
  readonly unsearched: boolean;
  readonly rules: AgentSettingsRules;
}

export const loadsProjectSettings = ({
  settingSources,
}: ClaudeStartOptions): boolean =>
  settingSources === undefined ||
  settingSources.some((source) => PROJECT_SOURCES.includes(source));

const textsIn = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((each): each is string => typeof each === 'string')
    : [];

export function withoutProjectSettings<T extends ClaudeStartOptions>(
  options: T,
  folder: string,
  { deny, ask }: AgentSettingsRules,
): T {
  if (!loadsProjectSettings(options)) return options;
  const { settings = {}, settingSources = ['user'] } = options;
  if (!isRecord(settings))
    throw new Error('These Claude settings cannot take more rules.');
  const permissions = isRecord(settings.permissions)
    ? settings.permissions
    : {};
  const more = (name: 'deny' | 'ask', rules: readonly string[]): object =>
    rules.length === 0
      ? {}
      : { [name]: [...new Set([...textsIn(permissions[name]), ...rules])] };
  return {
    ...options,
    settingSources: settingSources.filter(
      (source) => !PROJECT_SOURCES.includes(source),
    ),
    additionalDirectories: [
      ...new Set([...(options.additionalDirectories ?? []), folder]),
    ],
    env: {
      ...(options.env ?? process.env),
      [READ_MEMORY_OF_ADDED_FOLDERS]: '1',
    },
    settings: {
      ...settings,
      permissions: {
        ...permissions,
        ...more('deny', deny),
        ...more('ask', ask),
      },
    },
  };
}

type Hook = () => Promise<object>;

function withHooks<T extends ClaudeStartOptions>(
  options: T,
  added: Readonly<Record<string, Hook>>,
): T {
  const hooks: Record<string, unknown> = { ...options.hooks };
  for (const [name, hook] of Object.entries(added)) {
    const old: unknown = hooks[name];
    hooks[name] = [
      { hooks: [hook], timeout: HOOK_TIMEOUT_S, onFailure: 'block' },
      ...(Array.isArray(old) ? (old as unknown[]) : []),
    ];
  }
  return { ...options, hooks };
}

export interface ClaudeFolderSettings {
  readonly withheld: () => WithheldAgentSettings | undefined;
  readonly isWatched: () => Promise<boolean>;
  readonly check: () => Promise<boolean>;
  readonly apply: <T extends ClaudeStartOptions>(
    options: T,
    onChange: () => void,
  ) => T;
  readonly close: () => void;
}

export interface ClaudeSettingsGate {
  readonly open: (folder: string) => Promise<ClaudeFolderSettings>;
}

export function createClaudeSettingsGate(
  notes: Pick<AgentSettingsNotes, 'check' | 'isWatched' | 'rules' | 'onClosed'>,
): ClaudeSettingsGate {
  return {
    open: async (folder) => {
      const rulesAtStart = await notes.rules(folder);
      const look = (reach: 'loaded' | 'below'): Promise<AgentSettingsCheck> =>
        notes.check(folder, reach, 'claude').catch(() => ({
          agreed: false,
          changes: [],
          unsearched: true,
          rules: rulesAtStart,
        }));
      let withheld: WithheldAgentSettings | undefined;
      let changed: () => void = () => undefined;
      const check = async (reach: 'loaded' | 'below'): Promise<boolean> => {
        if (withheld) return false;
        const found = await look(reach);
        if (found.agreed) return true;
        withheld ??= found;
        return false;
      };
      const checkOrTell = async (
        reach: 'loaded' | 'below',
      ): Promise<boolean> => {
        const isAgreed = await check(reach);
        if (!isAgreed) changed();
        return isAgreed;
      };
      await check('below');
      const stopListening = notes.onClosed((closed) => {
        if (
          closed === undefined ||
          isPathInside(closed, folder) ||
          isPathInside(folder, closed)
        )
          void checkOrTell('below');
      });
      return {
        withheld: () => withheld,
        isWatched: () => notes.isWatched(folder).catch(() => true),
        check: () => check('below'),
        apply: (options, onChange) => {
          if (!loadsProjectSettings(options)) return options;
          if (withheld)
            return withoutProjectSettings(options, folder, withheld.rules);
          let isTold = false;
          changed = (): void => {
            if (isTold) return;
            isTold = true;
            onChange();
          };
          return withHooks(options, {
            ConfigChange: async () =>
              (await checkOrTell('below'))
                ? {}
                : { decision: 'block', reason: CLAUDE_SETTINGS_CHANGED },
            PreToolUse: async () =>
              (await checkOrTell('loaded'))
                ? {}
                : {
                    continue: false,
                    stopReason: CLAUDE_SETTINGS_CHANGED,
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: CLAUDE_SETTINGS_CHANGED,
                    },
                  },
          });
        },
        close: stopListening,
      };
    },
  };
}

export async function withheldForStep(
  gate: ClaudeSettingsGate,
  folder: string,
): Promise<{
  files: string[];
  unsearched: boolean;
  deny: string[];
  ask: string[];
} | null> {
  const settings = await gate.open(folder);
  settings.close();
  const withheld = settings.withheld();
  return withheld
    ? {
        files: withheld.changes
          .slice(0, MAX_LISTED_FILES)
          .map(({ path, kind }) => `${path} (${kind})`),
        unsearched: withheld.unsearched,
        deny: [...withheld.rules.deny],
        ask: [...withheld.rules.ask],
      }
    : null;
}
