import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  CLAUDE_SETTINGS_CHANGED,
  type ClaudeFolderSettings,
  type ClaudeSettingsGate,
  loadsProjectSettings,
  type WithheldAgentSettings,
} from '@canopy/core-runtime/node/agent/agent-settings/claude-start';

import type { AgentSettingsNotice } from '@canopy/core-runtime/node/agent/agent-settings';
import type { AgentChatTarget } from '@canopy/core-runtime/node/agent/session';

type Query = ReturnType<typeof query>;
type QueryInput = Parameters<typeof query>[0];

export interface ClaudeStarts {
  readonly gate: ClaudeSettingsGate;
  readonly onWithheld: (
    folder: string,
    withheld: WithheldAgentSettings,
  ) => void;
  readonly tellChat: (
    chat: AgentChatTarget,
    notice: AgentSettingsNotice,
  ) => void;
}

const CLOSED = 'Claude was closed before it started.';

let starts: ClaudeStarts | undefined;

export const claudeStarts = (): ClaudeStarts | undefined => starts;

export function checkClaudeStartsWith(next: ClaudeStarts | undefined): void {
  starts = next;
}

function startWhenChecked(
  startClaude: typeof query,
  { gate, onWithheld }: ClaudeStarts,
  { prompt, options = {} }: QueryInput,
): Query {
  const folder = options.cwd ?? process.cwd();
  let settings: ClaudeFolderSettings | undefined;
  let isClosed = false;
  let isChanged = false;
  let hasAnswer = false;

  const start = async (): Promise<Query> => {
    settings = await gate.open(folder);
    if (isClosed) {
      settings.close();
      throw new Error(CLOSED);
    }
    const withheld = settings.withheld();
    if (withheld) onWithheld(folder, withheld);
    const running: Query = startClaude({
      prompt,
      options: settings.apply(options, () => {
        isChanged = true;
        running.close();
      }),
    });
    return running;
  };
  const started = start();
  started.catch(() => undefined);

  const close = (): void => {
    isClosed = true;
    settings?.close();
    started.then(
      (running) => running.close(),
      () => undefined,
    );
  };
  const messages = (async function* (): AsyncGenerator<
    Awaited<ReturnType<Query['next']>>['value']
  > {
    try {
      for await (const message of await started) {
        hasAnswer ||= message.type === 'result';
        yield message;
      }
    } catch (error) {
      if (!isChanged) throw error;
    } finally {
      close();
    }
    if (isChanged && !hasAnswer) throw new Error(CLAUDE_SETTINGS_CHANGED);
  })();

  const own: Partial<Record<PropertyKey, unknown>> = {
    close,
    return: (value: undefined) => {
      close();
      return messages.return(value);
    },
    [Symbol.asyncDispose]: async () => {
      close();
      await messages.return(undefined);
    },
  };
  return new Proxy(messages, {
    get(target, key): unknown {
      if (key in own) return own[key];
      const value: unknown = Reflect.get(target, key);
      if (typeof value === 'function')
        return (value as (...input: unknown[]) => unknown).bind(target);
      if (value !== undefined || typeof key === 'symbol' || key === 'then')
        return value;
      return async (...input: unknown[]): Promise<unknown> => {
        const running = await started;
        const method: unknown = Reflect.get(running, key);
        if (typeof method !== 'function')
          throw new Error(`Claude can't do this: ${key}`);
        return Reflect.apply(method, running, input) as unknown;
      };
    },
  }) as Query;
}

export const checkedClaudeQuery =
  (startClaude: typeof query) =>
  (input: QueryInput): Query =>
    starts && loadsProjectSettings(input.options ?? {})
      ? startWhenChecked(startClaude, starts, input)
      : startClaude(input);

export const claudeQuery = checkedClaudeQuery((input) => query(input));
