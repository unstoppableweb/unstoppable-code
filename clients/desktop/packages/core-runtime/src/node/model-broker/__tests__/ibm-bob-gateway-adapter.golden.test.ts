import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CLAUDE_BROKER_ALLOWED_PATHS,
  CLAUDE_BROKER_ALLOWED_QUERIES,
  CLAUDE_BROKER_FORWARD_HEADERS,
  CODEX_BROKER_ALLOWED_PATHS,
  CodexGatewayProxyService,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from '..';

// IBM Bob through the loopback broker that desktop Claude, Codex and OpenCode
// routes use. The fake upstream answers with the shapes Bob returned in live
// qualification on 2026-12-03 (sanitized: no key, IDs replaced).

const BOB_KEY = 'bob-fixture-inference-key';
const USER_AGENT = 'bob-ide/2.0.1';

interface Seen {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

type Reply = (response: ServerResponse, request: IncomingMessage) => void;

let server: Server;
let origin: string;
let seen: Seen[];
let reply: Reply;
let upstreamClosed: Promise<void>;
let markUpstreamClosed: () => void;

function sse(lines: readonly string[]): string[] {
  return lines.map((line) => `${line}\n\n`);
}

function chunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-fixture',
    object: 'chat.completion.chunk',
    created: 1764800000,
    model: 'fast',
    ...payload,
  })}`;
}

const USAGE = {
  prompt_tokens: 120,
  completion_tokens: 18,
  total_tokens: 138,
  prompt_tokens_details: { cached_tokens: 20 },
  completion_tokens_details: { reasoning_tokens: 0 },
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 20,
  credits: 0.01,
};

/** A streamed tool call, as Bob sent it: pings, fragments, usage, metadata. */
const TOOL_STREAM = sse([
  `: ping${' '.repeat(2048)}`,
  chunk({
    choices: [{ index: 0, delta: { role: 'assistant', content: '' } }],
  }),
  chunk({ choices: [{ index: 0, delta: { content: 'Let me ' } }] }),
  chunk({ choices: [{ index: 0, delta: { content: 'add them.' } }] }),
  chunk({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: 'tooluse_fixture1',
              type: 'function',
              function: { name: 'add', arguments: '' },
            },
          ],
        },
      },
    ],
  }),
  chunk({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, function: { arguments: '{"a": 2, ' } }],
        },
      },
    ],
  }),
  chunk({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, function: { arguments: '"b": 3}' } }],
        },
      },
    ],
  }),
  chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
  chunk({ choices: [{ index: 0, delta: {} }], usage: USAGE }),
  chunk({
    choices: [],
    metadata: { 'x-bob-cache-expires-at-user': '2026-12-03T00:05:00Z' },
  }),
  'data: [DONE]',
]);

function writeFragmented(
  response: ServerResponse,
  parts: readonly string[],
): void {
  // Split every event across writes, mid-line, as a proxy may deliver it.
  const joined = parts.join('');
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (let offset = 0; offset < joined.length; offset += 37)
    response.write(joined.slice(offset, offset + 37));
  response.end();
}

beforeEach(async () => {
  seen = [];
  reply = (response): void => {
    response.writeHead(500).end();
  };
  ({ promise: upstreamClosed, resolve: markUpstreamClosed } =
    Promise.withResolvers<void>());
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (data: Buffer) => chunks.push(data));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      seen.push({
        path: request.url ?? '',
        headers: request.headers,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      });
      response.on('close', () => markUpstreamClosed());
      reply(response, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function withRoutes(
  run: (routes: {
    claude: string;
    codex: string;
    rejected: { status: number; version?: string }[];
  }) => Promise<void>,
): Promise<void> {
  const proxy = new CodexGatewayProxyService({ retryDelaysMs: [] });
  const rejected: { status: number; version?: string }[] = [];
  const common = {
    resolveToken: (): Promise<{ token: string; credentialVersion: string }> =>
      Promise.resolve({ token: BOB_KEY, credentialVersion: 'v1' }),
    inferenceAdapter: { kind: 'ibm-bob' as const, userAgent: USER_AGENT },
    onCredentialRejected: (status: 401 | 403, version?: string): void => {
      rejected.push({ status, version });
    },
  };
  try {
    const claude = await proxy.registerRoute({
      ...common,
      sessionId: 'bob-claude',
      upstreamUrl: `${origin}/inference`,
      allowedPaths: CLAUDE_BROKER_ALLOWED_PATHS,
      allowedQueries: CLAUDE_BROKER_ALLOWED_QUERIES,
      forwardHeaders: CLAUDE_BROKER_FORWARD_HEADERS,
    });
    const codex = await proxy.registerRoute({
      ...common,
      sessionId: 'bob-codex',
      upstreamUrl: `${origin}/inference/v1`,
      allowedPaths: CODEX_BROKER_ALLOWED_PATHS,
    });
    await run({ claude: claude.baseUrl, codex: codex.baseUrl, rejected });
  } finally {
    await proxy.shutdown();
  }
}

function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${LOOPBACK_BROKER_AUTH_TOKEN}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14',
      'user-agent': 'claude-cli/9.9.9 (external, sdk-ts)',
      'x-canopy-workspace-name': 'secret-project',
    },
    body: JSON.stringify(body),
  });
}

function events(
  text: string,
): { event?: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .filter((block) => block.trim() && !block.trimStart().startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))?.slice(7);
      const data = lines.find((l) => l.startsWith('data: '))?.slice(6) ?? '{}';
      return {
        ...(event ? { event } : {}),
        data: JSON.parse(data) as Record<string, unknown>,
      };
    });
}

const CLAUDE_TURN = {
  model: 'fast',
  max_tokens: 1024,
  stream: true,
  system: [
    {
      type: 'text',
      text: 'You are terse.',
      cache_control: { type: 'ephemeral' },
    },
  ],
  metadata: { user_id: 'account-identifier' },
  thinking: { type: 'enabled', budget_tokens: 2048 },
  tools: [
    {
      name: 'add',
      description: 'Add two numbers.',
      input_schema: {
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
        required: ['a', 'b'],
      },
    },
    { type: 'web_search_20250305', name: 'web_search' },
  ],
  tool_choice: { type: 'auto' },
  messages: [
    { role: 'user', content: 'What is 2 + 3? Use the tool.' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'earlier model', signature: 'sig' },
        {
          type: 'tool_use',
          id: 'tooluse_prior',
          name: 'add',
          input: { a: 1, b: 1 },
        },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tooluse_prior', content: '2' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
        },
        { type: 'text', text: 'Now 2 + 3.' },
      ],
    },
  ],
};

describe('IBM Bob gateway adapter through the loopback broker', () => {
  it('runs a streamed Claude tool turn as Bob Chat Completions with only x-api-key', async () => {
    reply = (response): void => writeFragmented(response, TOOL_STREAM);
    await withRoutes(async ({ claude }) => {
      const response = await post(
        `${claude}/v1/messages?beta=true`,
        CLAUDE_TURN,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(
        'text/event-stream',
      );
      const raw = await response.text();
      // Bob's padded `: ping` reaches the harness as a keepalive comment.
      expect(raw.startsWith(': keepalive\n\n')).toBe(true);
      const received = events(raw);

      expect(seen).toHaveLength(1);
      const [request] = seen;
      expect(request.path).toBe('/inference/v1/chat/completions');
      expect(request.headers['x-api-key']).toBe(BOB_KEY);
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers['user-agent']).toBe(USER_AGENT);
      expect(request.headers['anthropic-version']).toBeUndefined();
      expect(request.headers['anthropic-beta']).toBeUndefined();
      expect(request.headers['x-canopy-workspace-name']).toBeUndefined();
      expect(JSON.stringify(request.body)).not.toContain('account-identifier');
      expect(JSON.stringify(request.body)).not.toContain('cache_control');
      expect(request.body).toMatchObject({
        model: 'fast',
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 1024,
        tool_choice: 'auto',
        tools: [
          {
            type: 'function',
            function: { name: 'add', parameters: { required: ['a', 'b'] } },
          },
        ],
        messages: [
          { role: 'system', content: 'You are terse.' },
          { role: 'user', content: 'What is 2 + 3? Use the tool.' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'tooluse_prior',
                type: 'function',
                function: { name: 'add', arguments: '{"a":1,"b":1}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'tooluse_prior', content: '2' },
          { role: 'user' },
        ],
      });
      expect(request.body.tools).toHaveLength(1);
      expect(request.body).not.toHaveProperty('thinking');
      const lastUser = (request.body.messages as { content: string }[]).at(-1);
      expect(lastUser?.content).toContain('Now 2 + 3.');
      expect(lastUser?.content).toContain('not sent to IBM Bob');

      expect(received.map((e) => e.event)).toEqual([
        'message_start',
        'content_block_start',
        'content_block_delta',
        'content_block_delta',
        'content_block_stop',
        'content_block_start',
        'content_block_delta',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop',
      ]);
      const text = received
        .filter(
          (e) => (e.data.delta as { type?: string })?.type === 'text_delta',
        )
        .map((e) => (e.data.delta as { text: string }).text)
        .join('');
      expect(text).toBe('Let me add them.');
      expect(received[5].data.content_block).toEqual({
        type: 'tool_use',
        id: 'tooluse_fixture1',
        name: 'add',
        input: {},
      });
      const args = received
        .filter(
          (e) =>
            (e.data.delta as { type?: string })?.type === 'input_json_delta',
        )
        .map((e) => (e.data.delta as { partial_json: string }).partial_json)
        .join('');
      expect(JSON.parse(args)).toEqual({ a: 2, b: 3 });
      expect(received[9].data).toEqual({
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: {
          input_tokens: 100,
          output_tokens: 18,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 0,
        },
      });
    });
  });

  it('answers a non-streamed Claude request as an Anthropic message', async () => {
    reply = (response): void => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'chatcmpl-fixture',
          object: 'chat.completion',
          created: 1764800000,
          model: 'fast',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '5' },
              finish_reason: 'stop',
            },
          ],
          usage: USAGE,
          metadata: { 'x-bob-cache-expires-at-user': '2026-12-03T00:05:00Z' },
        }),
      );
    };
    await withRoutes(async ({ claude }) => {
      const response = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'What is 2 + 3?' }],
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        type: 'message',
        role: 'assistant',
        model: 'fast',
        content: [{ type: 'text', text: '5' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 18 },
      });
      expect(seen[0].body).toMatchObject({ stream: false });
    });
  });

  it('runs a Codex Responses turn with function results and a freeform tool', async () => {
    reply = (response): void =>
      writeFragmented(
        response,
        sse([
          chunk({ choices: [{ index: 0, delta: { content: 'Patching.' } }] }),
          chunk({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tooluse_fixture2',
                      type: 'function',
                      function: {
                        name: 'apply_patch',
                        arguments: '{"input": "*** Begin Patch\\n',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          chunk({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: '*** End Patch"}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          chunk({ choices: [], usage: USAGE }),
          'data: [DONE]',
        ]),
      );
    await withRoutes(async ({ codex }) => {
      const response = await post(`${codex}/responses`, {
        model: 'fast',
        instructions: 'You are Codex.',
        stream: true,
        store: false,
        reasoning: { effort: 'high' },
        prompt_cache_key: 'thread-1',
        tools: [
          {
            type: 'function',
            name: 'shell',
            description: 'Run a command.',
            parameters: {
              type: 'object',
              properties: { cmd: { type: 'string' } },
            },
          },
          { type: 'custom', name: 'apply_patch', description: 'Patch files.' },
          { type: 'web_search' },
        ],
        tool_choice: 'auto',
        parallel_tool_calls: false,
        input: [
          {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: 'Be careful.' }],
          },
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'List files, then fix.' }],
          },
          { type: 'reasoning', id: 'rs_1', summary: [] },
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'shell',
            arguments: '{"cmd":"ls"}',
          },
          { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' },
        ],
      });
      expect(response.status).toBe(200);
      const received = events(await response.text());

      const [request] = seen;
      expect(request.path).toBe('/inference/v1/chat/completions');
      expect(request.headers['x-api-key']).toBe(BOB_KEY);
      expect(request.headers.authorization).toBeUndefined();
      expect(request.body).toMatchObject({
        model: 'fast',
        stream: true,
        parallel_tool_calls: false,
        messages: [
          // Instructions and developer items join one leading system message.
          { role: 'system', content: 'You are Codex.\n\nBe careful.' },
          { role: 'user', content: 'List files, then fix.' },
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_1',
                function: { name: 'shell', arguments: '{"cmd":"ls"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'a.txt' },
        ],
      });
      expect(request.body).not.toHaveProperty('reasoning');
      expect(request.body).not.toHaveProperty('prompt_cache_key');
      expect(
        (request.body.tools as { function: { name: string } }[]).map(
          (t) => t.function.name,
        ),
      ).toEqual(['shell', 'apply_patch']);

      const types = received.map((e) => e.event);
      expect(types[0]).toBe('response.created');
      expect(types.at(-1)).toBe('response.completed');
      const done = received
        .filter((e) => e.event === 'response.output_item.done')
        .map((e) => e.data.item);
      expect(done).toEqual([
        expect.objectContaining({
          type: 'message',
          content: [
            { type: 'output_text', text: 'Patching.', annotations: [] },
          ],
        }),
        expect.objectContaining({
          type: 'custom_tool_call',
          call_id: 'tooluse_fixture2',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** End Patch',
        }),
      ]);
      expect(received.at(-1)?.data.response).toMatchObject({
        status: 'completed',
        usage: { input_tokens: 120, output_tokens: 18, total_tokens: 138 },
      });
      const sequence = received.map((e) => e.data.sequence_number);
      expect(sequence).toEqual(sequence.map((_, index) => index));
    });
  });

  it('starts a new call for a fragment with a new id and no index', async () => {
    const call = (id: string, name: string, args: string): string =>
      chunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { id, type: 'function', function: { name, arguments: args } },
              ],
            },
          },
        ],
      });
    reply = (response): void =>
      writeFragmented(
        response,
        sse([
          call('tooluse_a', 'add', '{"a": 1, "b": 2}'),
          call('tooluse_b', 'add', '{"a": 3, "b": 4}'),
          // Some backends finish a tool-calling turn with `stop`.
          chunk({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }),
          'data: [DONE]',
        ]),
      );
    await withRoutes(async ({ claude }) => {
      const response = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 64,
        stream: true,
        tools: [CLAUDE_TURN.tools[0]],
        messages: [{ role: 'user', content: 'Add twice.' }],
      });
      const received = events(await response.text());
      const blocks = received
        .filter((e) => e.event === 'content_block_start')
        .map((e) => (e.data.content_block as { id: string }).id);
      expect(blocks).toEqual(['tooluse_a', 'tooluse_b']);
      expect(
        received.find((e) => e.event === 'message_delta')?.data.delta,
      ).toEqual({ stop_reason: 'tool_use', stop_sequence: null });
      expect(received.at(-1)?.event).toBe('message_stop');
    });
  });

  it('sends nothing after a Codex response fails mid-chunk', async () => {
    reply = (response): void =>
      writeFragmented(
        response,
        sse([
          chunk({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tooluse_bad',
                      type: 'function',
                      function: {
                        name: 'apply_patch',
                        arguments: '{"input": 5}',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          // Text closes the malformed freeform call; the call after it must
          // never be announced once the response has failed.
          chunk({
            choices: [
              {
                index: 0,
                delta: {
                  content: 'Done.',
                  tool_calls: [
                    {
                      index: 1,
                      id: 'tooluse_late',
                      type: 'function',
                      function: { name: 'shell', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
          'data: [DONE]',
        ]),
      );
    await withRoutes(async ({ codex }) => {
      const response = await post(`${codex}/responses`, {
        model: 'fast',
        stream: true,
        tools: [
          { type: 'custom', name: 'apply_patch', description: 'Patch.' },
          { type: 'function', name: 'shell', parameters: { type: 'object' } },
        ],
        input: 'Patch it.',
      });
      const received = events(await response.text());
      expect(received.at(-1)?.event).toBe('response.failed');
      expect(JSON.stringify(received)).not.toContain('tooluse_late');
    });
  });

  it('refuses a Codex tool_choice that forces a tool Bob was not offered', async () => {
    await withRoutes(async ({ codex }) => {
      const response = await post(`${codex}/responses`, {
        model: 'fast',
        stream: true,
        tools: [{ type: 'web_search' }],
        tool_choice: { type: 'function', name: 'web_search' },
        input: 'Search.',
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { message: "IBM Bob can't use the web_search tool." },
      });
      expect(seen).toHaveLength(0);
    });
  });

  it('keeps a Codex chat going when its history holds what Bob cannot take', async () => {
    reply = (response): void => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    };
    await withRoutes(async ({ codex }) => {
      const response = await post(`${codex}/responses`, {
        model: 'fast',
        input: [
          { type: 'compaction', summary: 'Earlier turns.' },
          {
            type: 'function_call_output',
            call_id: 'call_compacted',
            output: 'a.txt',
          },
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_audio', audio: 'AAAA' },
              { type: 'input_text', text: 'Go on.' },
            ],
          },
        ],
      });
      expect(response.status).toBe(200);
      const messages = seen[0].body.messages as {
        role: string;
        content: string;
      }[];
      // The orphan result and the user's turn join one user message; the
      // unknown item is left out and the unknown part becomes a note.
      expect(messages).toHaveLength(1);
      expect(messages[0].role).toBe('user');
      expect(messages[0].content).toContain(
        'Result of an earlier tool call (call_compacted): a.txt',
      );
      expect(messages[0].content).toContain(
        '[input_audio content from this chat was not sent to IBM Bob.]',
      );
      expect(messages[0].content).toContain('Go on.');
      expect(JSON.stringify(messages)).not.toContain('compaction');
    });
  });

  it('fails a Claude stream whose tool arguments are not JSON', async () => {
    reply = (response): void =>
      writeFragmented(
        response,
        sse([
          chunk({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tooluse_cut',
                      type: 'function',
                      function: { name: 'add', arguments: '{"a": 2, "b"' },
                    },
                  ],
                },
              },
            ],
          }),
          chunk({
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          }),
          'data: [DONE]',
        ]),
      );
    await withRoutes(async ({ claude }) => {
      const response = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 64,
        stream: true,
        tools: [CLAUDE_TURN.tools[0]],
        messages: [{ role: 'user', content: 'Add.' }],
      });
      const received = events(await response.text());
      expect(received.at(-1)).toEqual({
        event: 'error',
        data: {
          type: 'error',
          error: {
            type: 'api_error',
            message: 'IBM Bob returned malformed tool arguments.',
          },
        },
      });
      expect(received.map((e) => e.event)).not.toContain('message_stop');
    });
  });

  it('refuses token counting without contacting Bob', async () => {
    await withRoutes(async ({ claude }) => {
      const response = await post(`${claude}/v1/messages/count_tokens`, {
        model: 'fast',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        type: 'error',
        error: { type: 'not_found_error' },
      });
      expect(seen).toHaveLength(0);
    });
  });

  it('marks only a 401 as a rejected key and tells a perimeter block apart', async () => {
    await withRoutes(async ({ claude, codex, rejected }) => {
      reply = (response): void => {
        response.writeHead(401, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: { message: `invalid JWT: ${BOB_KEY}` },
          }),
        );
      };
      const badKey = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(badKey.status).toBe(401);
      expect(await badKey.json()).toMatchObject({
        type: 'error',
        error: {
          type: 'authentication_error',
          message: 'invalid JWT: [redacted]',
        },
      });
      expect(rejected).toEqual([{ status: 401, version: 'v1' }]);

      reply = (response): void => {
        response
          .writeHead(403, {
            'content-type': 'text/html; charset=UTF-8',
            'cf-ray': 'fixture',
          })
          .end(
            '<!DOCTYPE html><html><title>Attention Required! | Cloudflare</title></html>',
          );
      };
      const blocked = await post(`${codex}/responses`, {
        model: 'fast',
        input: 'hi',
        stream: true,
      });
      expect(blocked.status).toBe(403);
      const body = (await blocked.json()) as {
        error: { message: string; type: string };
      };
      expect(body.error.type).toBe('permission_error');
      expect(body.error.message).toContain('before checking the API key');
      expect(body.error.message).not.toContain('<');

      reply = (response): void => {
        response
          .writeHead(429, {
            'content-type': 'application/json',
            'retry-after': '7',
          })
          .end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
      };
      const limited = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('7');
      expect(await limited.json()).toMatchObject({
        error: { type: 'rate_limit_error', message: 'Rate limit reached' },
      });

      // An HTML 401 is Bob's edge, not Bob: it answers 403 and never rejects
      // the key.
      reply = (response): void => {
        response
          .writeHead(401, { 'content-type': 'text/html' })
          .end('<!DOCTYPE html><title>401 Unauthorized</title>');
      };
      const edge401 = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(edge401.status).toBe(403);
      expect(await edge401.text()).toContain('before checking the API key');
      expect(rejected.filter((entry) => entry.status === 401)).toHaveLength(1);

      // Cloudflare's origin-error page keeps its retryable status.
      reply = (response): void => {
        response
          .writeHead(502, { 'content-type': 'text/html' })
          .end('<!DOCTYPE html><title>502 Bad gateway | Cloudflare</title>');
      };
      const outage = await post(`${codex}/responses`, {
        model: 'fast',
        input: 'hi',
        stream: true,
      });
      expect(outage.status).toBe(502);
      const outageText = await outage.text();
      expect(outageText).toContain('IBM Bob returned HTTP 502.');
      expect(outageText).not.toContain('before checking the API key');
    });
  });

  it('redacts an error Bob sends inside a stream', async () => {
    reply = (response): void =>
      writeFragmented(
        response,
        sse([
          chunk({ choices: [{ index: 0, delta: { content: 'Hi' } }] }),
          `data: ${JSON.stringify({ error: { message: `quota for ${BOB_KEY}\u0007 exceeded` } })}`,
        ]),
      );
    await withRoutes(async ({ claude }) => {
      const response = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      });
      const failure = events(await response.text()).find(
        (e) => e.event === 'error',
      );
      expect(failure?.data).toEqual({
        type: 'error',
        error: { type: 'api_error', message: 'quota for [redacted]  exceeded' },
      });
    });
  });

  it("continues a chat whose history holds Claude's server tool blocks", async () => {
    reply = (response): void => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    };
    await withRoutes(async ({ claude }) => {
      const response = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 32,
        messages: [
          { role: 'user', content: 'Search the web.' },
          {
            role: 'assistant',
            content: [
              {
                type: 'server_tool_use',
                id: 'srvtoolu_1',
                name: 'web_search',
                input: { query: 'x' },
              },
              { type: 'text', text: 'Found it.' },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'web_search_tool_result',
                tool_use_id: 'srvtoolu_1',
                content: [],
              },
              { type: 'text', text: 'Thanks.' },
            ],
          },
        ],
      });
      expect(response.status).toBe(200);
      const sent = JSON.stringify(seen[0].body.messages);
      expect(sent).toContain(
        'server_tool_use block from this chat was not sent',
      );
      expect(sent).toContain('Found it.');
    });
  });

  it('ends a stream Bob drops with an error, never a finished message', async () => {
    reply = (response): void => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        sse([
          chunk({ choices: [{ index: 0, delta: { content: 'Half' } }] }),
        ]).join(''),
      );
      setTimeout(() => response.destroy(), 20);
    };
    await withRoutes(async ({ claude }) => {
      const response = await post(`${claude}/v1/messages`, {
        model: 'fast',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      });
      const text = await response.text().catch(() => '');
      const received = events(
        text
          .split('\n\n')
          .filter((b) => b.includes('data: '))
          .join('\n\n'),
      );
      expect(received.map((e) => e.event)).not.toContain('message_stop');
      expect(received.map((e) => e.event)).toContain('error');
    });
  });

  it('cancels the Bob request when the harness disconnects mid-stream', async () => {
    reply = (response): void => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        sse([
          chunk({ choices: [{ index: 0, delta: { content: 'Hello' } }] }),
        ]).join(''),
      );
      // Keep the stream open; only the disconnect should end it.
    };
    await withRoutes(async ({ claude }) => {
      const controller = new AbortController();
      const response = await fetch(`${claude}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${LOOPBACK_BROKER_AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          model: 'fast',
          max_tokens: 64,
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        signal: controller.signal,
      });
      const reader = response.body?.getReader();
      const first = await reader?.read();
      expect(new TextDecoder().decode(first?.value)).toContain('message_start');
      controller.abort();
      await expect(upstreamClosed).resolves.toBeUndefined();
    });
  });
});
