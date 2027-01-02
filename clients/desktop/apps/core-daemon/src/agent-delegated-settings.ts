import {
  type ClaudeFolderSettings,
  type ClaudeSettingsGate,
  type ClaudeStartOptions,
  withheldSettingsText,
} from '@canopy/core-runtime/node/agent/agent-settings';

type Stream = AsyncIterable<unknown> & { close(): void };

export const DELEGATED_CLAUDE_SETTINGS_CHANGED =
  "This project's agent settings changed while the agent was working, so it was stopped. Start it again: it then runs without the changed settings.";

export interface DelegatedClaudeSettings<Options, Query> {
  readonly open: (cwd: string) => Promise<void>;
  readonly query: (
    options: Options,
    start: (options: Options) => Query,
  ) => Query;
  readonly close: () => void;
}

export function createDelegatedClaudeSettings<
  Options extends ClaudeStartOptions,
  Query extends Stream,
>({
  gate,
  stopped,
  tell,
}: {
  readonly gate: ClaudeSettingsGate | undefined;
  readonly stopped: (message: string) => Error;
  readonly tell: (text: string) => void;
}): DelegatedClaudeSettings<Options, Query> {
  let folder: ClaudeFolderSettings | undefined;
  return {
    open: async (cwd) => {
      folder?.close();
      folder = await gate?.open(cwd);
      const withheld = folder?.withheld();
      if (withheld) tell(withheldSettingsText(withheld, false, false));
    },
    query: (options, start) => {
      if (!folder) return start(options);
      let isChanged = false;
      const settings = folder;
      const stream = start(
        settings.apply(options, () => {
          isChanged = true;
          const withheld = settings.withheld();
          if (withheld) tell(withheldSettingsText(withheld, false, false));
          stream.close();
        }),
      );
      const events = async function* (): AsyncGenerator<unknown> {
        try {
          for await (const event of stream) {
            if (isChanged) break;
            yield event;
          }
        } catch (error) {
          if (!isChanged) throw error;
        }
        if (isChanged) throw stopped(DELEGATED_CLAUDE_SETTINGS_CHANGED);
      };
      return new Proxy(stream, {
        get: (target, name): unknown => {
          if (name === Symbol.asyncIterator) return events;
          const value: unknown = Reflect.get(target, name);
          return typeof value === 'function'
            ? (value.bind(target) as unknown)
            : value;
        },
      });
    },
    close: () => folder?.close(),
  };
}
