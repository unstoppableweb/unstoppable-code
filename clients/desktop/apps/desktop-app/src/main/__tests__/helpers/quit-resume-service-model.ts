import { randomUUID } from 'node:crypto';

export * from '@anthropic-ai/claude-agent-sdk';

type AskTool = (
  name: string,
  input: Readonly<Record<string, unknown>>,
  context: { readonly signal: AbortSignal; readonly toolUseID: string },
) => Promise<unknown>;

export const LAST_FILE = 'z-last.txt';

export const model: {
  finishes: boolean;
  onPrompt: (
    chatId: string,
    session: string,
    mode: string,
    cwd: string,
  ) => void;
  onTool: (chatId: string, signal: AbortSignal) => void;
} = {
  finishes: false,
  onPrompt: () => undefined,
  onTool: () => undefined,
};
export const chatOf = new Map<string, string>();
const wakes = new Map<string, PromiseWithResolvers<void>>();
const wakeOf = (chatId: string): PromiseWithResolvers<void> => {
  const wake = wakes.get(chatId) ?? Promise.withResolvers<void>();
  wakes.set(chatId, wake);
  return wake;
};
export const wake = (chatId: string): void => wakeOf(chatId).resolve();

export function query({
  prompt,
  options,
}: {
  readonly prompt: AsyncIterable<unknown>;
  readonly options: Readonly<Record<string, unknown>>;
}): unknown {
  const { resume, abortController } = options;
  const session = typeof resume === 'string' ? resume : randomUUID();
  const gone = Promise.withResolvers<void>();
  if (abortController instanceof AbortController)
    abortController.signal.addEventListener('abort', () => gone.resolve());

  const frame = (fields: object): object => ({
    ...fields,
    session_id: session,
    uuid: randomUUID(),
  });
  const says = (text: string): object =>
    frame({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: `msg-${randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
  const ends = (text: string): object =>
    frame({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      num_turns: 1,
      duration_ms: 1,
      duration_api_ms: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
    });
  const task = (fields: object): object =>
    frame({
      type: 'system',
      parent_tool_use_id: null,
      task_id: `background-${session}`,
      ...fields,
    });

  const stream = (async function* (): AsyncGenerator<object> {
    let first = true;
    for await (const message of prompt) {
      const text = JSON.stringify(message);
      const chatId =
        /Question of ([a-z-]+)/.exec(text)?.[1] ?? chatOf.get(session) ?? '';
      chatOf.set(session, chatId);
      if (first)
        yield frame({
          type: 'system',
          subtype: 'init',
          model: 'claude-sonnet-4-5',
          tools: [],
          mcp_servers: [],
          cwd: '/',
          permissionMode: 'default',
          apiKeySource: 'none',
          slash_commands: [],
        });
      first = false;
      model.onPrompt(
        chatId,
        session,
        String(options.permissionMode),
        String(options.cwd),
      );
      if (model.finishes) {
        if (options.permissionMode !== 'bypassPermissions') {
          const tool = new AbortController();
          model.onTool(chatId, tool.signal);
          await (options.canUseTool as AskTool)(
            'Bash',
            { command: 'touch report.txt' },
            { signal: tool.signal, toolUseID: `tool-${randomUUID()}` },
          );
          tool.abort();
        }
        yield says(`Finished ${chatId}`);
        yield ends(`Finished ${chatId}`);
        continue;
      }
      if (chatId === 'wake-up') {
        yield task({
          subtype: 'task_started',
          task_type: 'local_agent',
          is_backgrounded: true,
        });
        yield says('Started the background work');
        yield ends('Started the background work');
        await Promise.race([wakeOf(chatId).promise, gone.promise]);
        yield task({
          subtype: 'task_notification',
          status: 'completed',
          summary: 'The background work is done',
          output_file: '',
        });
      }
      yield says(`Working on ${chatId}`);
      if (chatId === 'running') {
        await Promise.race([wakeOf(chatId).promise, gone.promise]);
        yield ends(`Working on ${chatId}`);
        continue;
      }
      await gone.promise;
      return;
    }
  })();

  return new Proxy(stream, {
    get(target, key): unknown {
      const value: unknown = Reflect.get(target, key);
      if (typeof value === 'function')
        return (...given: unknown[]): unknown => {
          if (key === 'return') gone.resolve();
          return Reflect.apply(value, target, given);
        };
      if (value !== undefined || typeof key === 'symbol') return value;
      return (): Promise<void> => {
        if (key === 'close' || key === 'interrupt') gone.resolve();
        return Promise.resolve();
      };
    },
  });
}
