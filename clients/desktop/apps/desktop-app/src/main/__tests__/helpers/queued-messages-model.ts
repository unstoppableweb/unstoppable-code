import { randomUUID } from 'node:crypto';

export * from '@anthropic-ai/claude-agent-sdk';

let starts = Promise.withResolvers<void>();
starts.resolve();
export const holdStarts = (): void => {
  starts = Promise.withResolvers<void>();
};
let busyTurn = Promise.withResolvers<void>();
export const releaseStarts = (): void => {
  starts.resolve();
  busyTurn.resolve();
  busyTurn = Promise.withResolvers<void>();
};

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
  const stream = (async function* (): AsyncGenerator<object> {
    let first = true;
    await Promise.race([starts.promise, gone.promise]);
    for await (const message of prompt) {
      const text = JSON.stringify(message);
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
      const name = /message ([a-z]+)/.exec(text)?.[1] ?? '';
      if (text.includes('stays busy')) {
        yield says('Still busy');
        await Promise.race([busyTurn.promise, gone.promise]);
      }
      yield says(`Answer to ${name}`);
      yield ends(`Answer to ${name}`);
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
