import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  ClaudeHookCallbackBodySchema,
  type ClaudeHookCallbackBody,
  type ClaudeHookReply,
} from '@canopy/protocol/canopy-core';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  isManagedDelegationAppToolKey,
  type CanopyInjectedToolKey,
} from '../../lib/canopy-injected-tools';
import {
  REPORT_STRUCTURED_RESULT_DESCRIPTION,
  REPORT_STRUCTURED_RESULT_TOOL_NAME,
  reportStructuredResultReply,
  type ReportStructuredResultOutcome,
} from '../../lib/canopy-injected-tool-surfaces';
import {
  ADD_LEDGER_ENTRY_DESCRIPTION,
  SEARCH_LEDGER_ENTRIES_DESCRIPTION,
  UPDATE_LEDGER_ENTRY_DESCRIPTION,
  addLedgerEntryJsonSchema,
  searchLedgerEntriesJsonSchema,
  updateLedgerEntryJsonSchema,
} from '../ledger-tools/definitions';
import { canopyToolUnavailable, executeCanopyToolCall } from './execute';
import type {
  CanopyToolExecutorContext,
  CanopyToolExecutorRuntime,
  CanopyToolHostFamilies,
  CanopyToolTextResult,
} from './executor-ports';
import toolDefinitions from './generated/tool-definitions.json';
import { CANOPY_SECRET_TOOLS } from './secret-tools';

export type CanopyToolKey = CanopyInjectedToolKey;

export function isCodexTurnToolKey(key: CanopyToolKey): boolean {
  return key !== 'delegate_task' && !isManagedDelegationAppToolKey(key);
}

const LOOPBACK_HOST = '127.0.0.1';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const KEEPALIVE_MS = 15_000;

export interface AdvertisedTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface CanopyToolListing extends Readonly<AdvertisedTool> {
  readonly key: CanopyToolKey;
}

export interface CanopyToolHostTools {
  list(): readonly Readonly<AdvertisedTool>[];
  call(
    name: string,
    rawArgs: unknown,
    context: CanopyToolExecutorContext,
  ): Promise<CanopyToolTextResult> | undefined;
}

function isCanopyInjectedToolKey(key: string): key is CanopyInjectedToolKey {
  return Object.prototype.hasOwnProperty.call(
    CANOPY_INJECTED_TOOL_REGISTRY,
    key,
  );
}

const LEDGER_TOOLS: readonly {
  readonly key: CanopyInjectedToolKey;
  readonly description: string;
  readonly inputSchema: unknown;
}[] = [
  {
    key: 'add_ledger_entry',
    description: ADD_LEDGER_ENTRY_DESCRIPTION,
    inputSchema: addLedgerEntryJsonSchema,
  },
  {
    key: 'search_ledger_entries',
    description: SEARCH_LEDGER_ENTRIES_DESCRIPTION,
    inputSchema: searchLedgerEntriesJsonSchema,
  },
  {
    key: 'update_ledger_entry',
    description: UPDATE_LEDGER_ENTRY_DESCRIPTION,
    inputSchema: updateLedgerEntryJsonSchema,
  },
];

const DEFINITIONS_BY_NAME = new Map<
  string,
  {
    key: CanopyInjectedToolKey;
    tool: AdvertisedTool;
    coworkTool?: AdvertisedTool;
  }
>();
for (const tool of toolDefinitions.tools) {
  if (!isCanopyInjectedToolKey(tool.key)) continue;
  const { name, description } = tool;
  DEFINITIONS_BY_NAME.set(name, {
    key: tool.key,
    tool: { name, description, inputSchema: tool.inputSchema },
    ...('coworkInputSchema' in tool && {
      coworkTool: { name, description, inputSchema: tool.coworkInputSchema },
    }),
  });
}
for (const { key, description, inputSchema } of [
  ...LEDGER_TOOLS,
  ...CANOPY_SECRET_TOOLS,
]) {
  const name = CANOPY_INJECTED_TOOL_REGISTRY[key].displayName;
  DEFINITIONS_BY_NAME.set(name, {
    key,
    tool: { name, description, inputSchema },
  });
}

export function canopyToolDefinition(name: string): AdvertisedTool {
  const definition = DEFINITIONS_BY_NAME.get(name);
  if (!definition) throw new Error(`No tool is named ${name}.`);
  return definition.tool;
}

const LONG_CALL_NAMES: ReadonlySet<string> = new Set(
  CANOPY_SECRET_TOOLS.map(
    ({ key }) => CANOPY_INJECTED_TOOL_REGISTRY[key].displayName,
  ),
);

function failedToolResult(name: string, error: unknown): CanopyToolTextResult {
  return {
    isError: true,
    text:
      error instanceof CanopyOperationError
        ? `${name} failed: ${error.payload.message}`
        : `${name} failed. Continue without it, or try again.`,
  };
}

export type CanopyToolUiPort = Pick<
  CanopyToolExecutorRuntime,
  'requestUserAnswers' | 'showFiles'
>;

export type CanopyToolClaudeHookHandler = (
  body: ClaudeHookCallbackBody,
  signal: AbortSignal,
) => Promise<ClaudeHookReply | undefined>;

export interface CanopyToolStructuredResult {
  inputSchema: Record<string, unknown>;
  report(payload: unknown): ReportStructuredResultOutcome;
}

export interface CanopyToolServerCall {
  readonly key: CanopyToolKey;
  readonly name: string;
  readonly args: unknown;
  readonly callId: string;
  readonly signal: AbortSignal;
}

export type CanopyToolCallRunner = (
  call: CanopyToolServerCall,
  run: () => Promise<CanopyToolTextResult>,
) => Promise<CanopyToolTextResult>;

export type CanopyToolOwnCallRunner = (
  call: Omit<CanopyToolServerCall, 'key'>,
  run: () => Promise<CanopyToolTextResult>,
) => Promise<CanopyToolTextResult>;

export type CanopyToolCallLimit = (call: {
  readonly name: string;
  readonly args: unknown;
  readonly toolUseId?: string;
  readonly signal?: AbortSignal;
}) => Promise<string | null>;

export const CANOPY_TOOL_LIMIT_UNREAD =
  "The limits of this turn couldn't be checked, so nothing was done.";

export interface CanopyToolServerRouteTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  run(
    args: unknown,
    context: CanopyToolExecutorContext,
  ): Promise<CanopyToolTextResult>;
}

export const CANOPY_TOOL_RESULT_UNVERIFIED =
  'The tool result could not be verified. Please try again.';

export const CANOPY_TOOL_ANSWER_UNCHECKED =
  "This tool's answer couldn't be checked for saved secrets, so it isn't shown. The tool may have run.";

export type CanopyToolAnswerHiding = (text: string) => string | undefined;

export interface CanopyToolRouteAccess {
  readonly token: string;
  offers(key: CanopyToolKey): boolean;
  authorize(
    key: CanopyToolKey,
    args: Record<string, unknown>,
    call: { readonly requestId: string; readonly signal: AbortSignal },
  ): Promise<boolean>;
  authorizeOwn?(
    name: string,
    args: Record<string, unknown>,
    call: { readonly toolUseId: string; readonly signal: AbortSignal },
  ): Promise<boolean>;
  declare?(tool: AdvertisedTool): AdvertisedTool;
  approved?(call: {
    readonly key: CanopyToolKey;
    readonly args: Record<string, unknown>;
    readonly toolUseId: string;
  }): void;
  answering?(call: {
    readonly requestId: string;
    readonly toolUseId: string;
    readonly result: unknown;
  }): void;
  answered?(call: {
    readonly key: CanopyToolKey;
    readonly toolUseId: string;
  }): void;
}

export interface CanopyToolServerRouteOptions {
  serverName: string;
  routeTools?: () => readonly CanopyToolServerRouteTool[];
  runtime: CanopyToolExecutorRuntime;
  served: ReadonlySet<CanopyToolKey>;
  hostFamilies?: CanopyToolHostFamilies;
  inCowork?: boolean;
  ready?: Promise<void>;
  admitCall?: () => void;
  runCall?: CanopyToolCallRunner;
  runOwnCall?: CanopyToolOwnCallRunner;
  limitCall?: CanopyToolCallLimit;
  hideAnswer?: CanopyToolAnswerHiding;
  access?: CanopyToolRouteAccess;
  signal?: AbortSignal;
  claudeHooks?: CanopyToolClaudeHookHandler;
  structuredResult?: CanopyToolStructuredResult;
  hostTools?: CanopyToolHostTools;
}

export interface CanopyToolLocalCalls {
  list(): Promise<readonly CanopyToolListing[]>;
  call(
    key: CanopyToolKey,
    rawArgs: unknown,
    context: CanopyToolExecutorContext,
  ): Promise<CanopyToolTextResult>;
}

export interface CanopyToolServerRegistration {
  readonly routeId: string;
  readonly url: string;
  readonly authorization: string;
  readonly hookUrl?: string;
  readonly local: CanopyToolLocalCalls;
  close(): void;
}

export interface CanopyToolServer {
  start(): Promise<void>;
  stop(): Promise<void>;
  listening(): boolean;
  register(options: CanopyToolServerRouteOptions): CanopyToolServerRegistration;
}

interface RegisteredRoute extends CanopyToolServerRouteOptions {
  routeId: string;
  token: Buffer;
  revoked: AbortController;
}

type JsonRpcResponse = Record<string, unknown>;

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolUseIdFrom(meta: unknown): string | undefined {
  const toolUseId = isRecord(meta) ? meta['claudecode/toolUseId'] : undefined;
  return typeof toolUseId === 'string' &&
    toolUseId.length > 0 &&
    toolUseId.length <= 512
    ? toolUseId
    : undefined;
}

function toMcpToolResult(result: CanopyToolTextResult): JsonRpcResponse {
  const image = result.imageDataUrl?.match(
    /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/,
  );
  return {
    content: [
      { type: 'text', text: result.text },
      ...(image ? [{ type: 'image', mimeType: image[1], data: image[2] }] : []),
    ],
    ...(result.isError ? { isError: true } : {}),
  };
}

function hiddenAnswer(
  hide: CanopyToolAnswerHiding,
  reply: JsonRpcResponse,
): JsonRpcResponse {
  const checked = (text: unknown): string => {
    const hidden = typeof text === 'string' ? hide(text) : undefined;
    if (hidden === undefined) throw new Error(CANOPY_TOOL_ANSWER_UNCHECKED);
    return hidden;
  };
  const { result, error } = reply;
  try {
    if (isRecord(error))
      return { ...reply, error: { ...error, message: checked(error.message) } };
    if (!isRecord(result) || !Array.isArray(result.content))
      throw new Error(CANOPY_TOOL_ANSWER_UNCHECKED);
    const content = result.content.map((part: unknown) =>
      isRecord(part) && part.type === 'text'
        ? { ...part, text: checked(part.text) }
        : part,
    );
    return { ...reply, result: { ...result, content } };
  } catch {
    return {
      jsonrpc: reply.jsonrpc,
      id: reply.id,
      result: toMcpToolResult({
        isError: true,
        text: CANOPY_TOOL_ANSWER_UNCHECKED,
      }),
    };
  }
}

const servesTool = (
  route: CanopyToolServerRouteOptions,
  key: CanopyToolKey,
): boolean => route.served.has(key) && (route.access?.offers(key) ?? true);

function servedTools(route: CanopyToolServerRouteOptions): CanopyToolListing[] {
  return [...DEFINITIONS_BY_NAME.values()]
    .filter(({ key }) => servesTool(route, key))
    .map(({ key, tool, coworkTool }) => {
      const shown = route.inCowork ? (coworkTool ?? tool) : tool;
      return { key, ...(route.access?.declare?.(shown) ?? shown) };
    });
}

function bearerMatches(header: string | undefined, token: Buffer): boolean {
  const prefix = 'Bearer ';
  if (header === undefined || !header.startsWith(prefix)) return false;
  const presented = Buffer.from(header.slice(prefix.length), 'utf8');
  return presented.length === token.length && timingSafeEqual(presented, token);
}

function readBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      request.resume();
      resolve(null);
      return;
    }
    const collect = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        request.off('data', collect);
        request.resume();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    request.on('data', collect);
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function send(
  response: ServerResponse,
  status: number,
  body?: JsonRpcResponse,
): void {
  if (body === undefined) {
    response.writeHead(status).end();
    return;
  }
  response
    .writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify(body));
}

function isLongCall(payload: unknown): boolean {
  return (
    isRecord(payload) &&
    'id' in payload &&
    payload.method === 'tools/call' &&
    isRecord(payload.params) &&
    typeof payload.params.name === 'string' &&
    LONG_CALL_NAMES.has(payload.params.name)
  );
}

function progressTokenOf(payload: unknown): string | number | undefined {
  const params = isRecord(payload) ? payload.params : undefined;
  const meta = isRecord(params) ? params._meta : undefined;
  const token = isRecord(meta) ? meta.progressToken : undefined;
  return typeof token === 'string' || typeof token === 'number'
    ? token
    : undefined;
}

async function streamReply(
  response: ServerResponse,
  payload: unknown,
  run: () => Promise<JsonRpcResponse | null>,
): Promise<void> {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
  });
  response.flushHeaders();
  const progressToken = progressTokenOf(payload);
  let progress = 0;
  const keepAlive = setInterval(() => {
    response.write(': keepalive\n\n');
    if (progressToken === undefined) return;
    progress += 1;
    response.write(
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken, progress },
      })}\n\n`,
    );
  }, KEEPALIVE_MS);
  try {
    const reply = await run();
    if (reply !== null) response.write(`data: ${JSON.stringify(reply)}\n\n`);
  } finally {
    clearInterval(keepAlive);
    response.end();
  }
}

export function createCanopyToolServer(
  options: { maxBodyBytes?: number } = {},
): CanopyToolServer {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const routes = new Map<string, RegisteredRoute>();
  const inFlight = new Set<AbortController>();
  let server: Server | undefined;
  let starting: Promise<void> | undefined;
  let port: number | undefined;

  const ownToolsOf = (
    route: RegisteredRoute,
  ): readonly CanopyToolServerRouteTool[] =>
    (route.access && !route.access.authorizeOwn) ||
    (route.runCall && !route.runOwnCall)
      ? []
      : (route.routeTools?.() ?? []);

  const hostToolsOf = (
    route: RegisteredRoute,
  ): CanopyToolHostTools | undefined =>
    route.access || route.runCall ? undefined : route.hostTools;

  async function callAllowed(
    route: RegisteredRoute,
    key: CanopyInjectedToolKey,
    args: unknown,
    requestId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!route.access) return true;
    try {
      return (
        (await route.access.authorize(key, isRecord(args) ? args : {}, {
          requestId,
          signal,
        })) && !signal.aborted
      );
    } catch {
      return false;
    }
  }

  async function withinLimit(
    { limitCall }: RegisteredRoute,
    name: string,
    args: unknown,
    { toolUseId, signal }: CanopyToolExecutorContext,
    run: () => Promise<CanopyToolTextResult>,
  ): Promise<CanopyToolTextResult> {
    if (!limitCall) return run();
    const refusal = await limitCall({ name, args, toolUseId, signal }).catch(
      () => CANOPY_TOOL_LIMIT_UNREAD,
    );
    if (signal?.aborted) return canopyToolUnavailable();
    return refusal === null ? run() : { isError: true, text: refusal };
  }

  function tellAnswering(
    { access }: RegisteredRoute,
    requestId: string,
    toolUseId: string,
    result: CanopyToolTextResult,
  ): CanopyToolTextResult {
    try {
      access?.answering?.({
        requestId,
        toolUseId,
        result: toMcpToolResult(result),
      });
      return result;
    } catch {
      return { isError: true, text: CANOPY_TOOL_RESULT_UNVERIFIED };
    }
  }

  async function callOwnTool(
    route: RegisteredRoute,
    tool: CanopyToolServerRouteTool,
    args: unknown,
    context: CanopyToolExecutorContext & { readonly signal: AbortSignal },
  ): Promise<CanopyToolTextResult> {
    const { access, runOwnCall } = route;
    if (!access && !runOwnCall)
      return withinLimit(route, tool.name, args, context, () =>
        tool.run(args, context),
      );
    const { signal, toolUseId = randomUUID() } = context;
    const allowed =
      !access ||
      (await access
        .authorizeOwn?.(tool.name, isRecord(args) ? args : {}, {
          toolUseId,
          signal,
        })
        .catch(() => false));
    if (allowed !== true || signal.aborted)
      return { isError: true, text: `${tool.name} was denied.` };
    const run = (): Promise<CanopyToolTextResult> =>
      withinLimit(route, tool.name, args, { toolUseId, signal }, () =>
        tool.run(args, { ...context, toolUseId, invocationId: toolUseId }),
      );
    const result = await (runOwnCall
      ? runOwnCall({ name: tool.name, args, callId: toolUseId, signal }, run)
      : run());
    return tellAnswering(route, toolUseId, toolUseId, result);
  }

  async function callServedTool(
    route: RegisteredRoute,
    { key, name }: { readonly key: CanopyToolKey; readonly name: string },
    rawArgs: unknown,
    context: CanopyToolExecutorContext & { readonly signal: AbortSignal },
    onSent?: (run: () => void) => void,
  ): Promise<CanopyToolTextResult> {
    if (!servesTool(route, key)) return canopyToolUnavailable();
    const requestId = randomUUID();
    if (!(await callAllowed(route, key, rawArgs, requestId, context.signal)))
      return {
        isError: true,
        text: `${name} was not approved, so it did not run.`,
      };
    let given = context;
    if (route.access?.approved) {
      const toolUseId = context.toolUseId ?? randomUUID();
      given = {
        ...context,
        toolUseId,
        invocationId: context.invocationId ?? `claude:${toolUseId}`,
      };
      route.access.approved({
        key,
        args: isRecord(rawArgs) ? rawArgs : {},
        toolUseId,
      });
      onSent?.(() => route.access?.answered?.({ key, toolUseId }));
    }
    const execute = (
      callContext: CanopyToolExecutorContext,
    ): Promise<CanopyToolTextResult> =>
      withinLimit(route, name, rawArgs, callContext, () =>
        executeCanopyToolCall(
          key,
          rawArgs,
          {
            runtime: route.runtime,
            ...(route.hostFamilies && { hostFamilies: route.hostFamilies }),
          },
          callContext,
        ),
      );
    const { runCall } = route;
    const run = (): Promise<CanopyToolTextResult> => {
      if (!runCall) return execute(given);
      const callId = given.toolUseId ?? `app-tool-${randomUUID()}`;
      return runCall(
        { key, name, args: rawArgs, callId, signal: given.signal },
        () => execute({ invocationId: callId, ...given, toolUseId: callId }),
      );
    };
    const result = await run().catch((error: unknown) =>
      failedToolResult(name, error),
    );
    return given.toolUseId === undefined
      ? result
      : tellAnswering(route, requestId, given.toolUseId, result);
  }

  async function handleRpc(
    route: RegisteredRoute,
    payload: unknown,
    signal: AbortSignal,
    onSent: (run: () => void) => void,
  ): Promise<JsonRpcResponse | null> {
    const reply = await answerRpc(route, payload, signal, onSent);
    return route.hideAnswer &&
      reply &&
      isRecord(payload) &&
      payload.method === 'tools/call'
      ? hiddenAnswer(route.hideAnswer, reply)
      : reply;
  }

  async function answerRpc(
    route: RegisteredRoute,
    payload: unknown,
    signal: AbortSignal,
    onSent: (run: () => void) => void,
  ): Promise<JsonRpcResponse | null> {
    if (!isRecord(payload))
      return jsonRpcError(null, -32600, 'Invalid request');
    if (!('id' in payload)) return null;
    const { id } = payload;
    const params = isRecord(payload.params) ? payload.params : {};
    if (payload.method === 'tools/list' || payload.method === 'tools/call')
      await route.ready;
    switch (payload.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: route.serverName, version: '1.0.0' },
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              ...servedTools(route).map(
                ({ description, inputSchema, name }) => ({
                  name,
                  description,
                  inputSchema,
                }),
              ),
              ...ownToolsOf(route).map(
                ({ name, description, inputSchema }) => ({
                  name,
                  description,
                  inputSchema,
                }),
              ),
              ...(hostToolsOf(route)?.list() ?? []),
              ...(route.structuredResult
                ? [
                    {
                      name: REPORT_STRUCTURED_RESULT_TOOL_NAME,
                      description: REPORT_STRUCTURED_RESULT_DESCRIPTION,
                      inputSchema: route.structuredResult.inputSchema,
                    },
                  ]
                : []),
            ],
          },
        };
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        try {
          route.admitCall?.();
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: toMcpToolResult(failedToolResult(name, error)),
          };
        }
        if (
          name === REPORT_STRUCTURED_RESULT_TOOL_NAME &&
          route.structuredResult
        ) {
          let outcome: ReportStructuredResultOutcome;
          try {
            outcome = route.structuredResult.report(params.arguments ?? {});
          } catch {
            return jsonRpcError(
              id,
              -32603,
              'The structured result could not be recorded.',
            );
          }
          return {
            jsonrpc: '2.0',
            id,
            result: toMcpToolResult(reportStructuredResultReply(outcome)),
          };
        }
        const toolUseId = toolUseIdFrom(params._meta);
        const context = {
          signal,
          ...(toolUseId !== undefined && {
            toolUseId,
            invocationId: `claude:${toolUseId}`,
          }),
        };
        const args = params.arguments ?? {};
        const own = ownToolsOf(route).find((tool) => tool.name === name);
        const host = hostToolsOf(route);
        const ran = own
          ? callOwnTool(route, own, args, context)
          : host?.list().some((tool) => tool.name === name)
            ? withinLimit(
                route,
                name,
                args,
                context,
                async () =>
                  (await host.call(name, args, context)) ??
                  canopyToolUnavailable(),
              )
            : host?.call(name, args, context);
        if (ran)
          return {
            jsonrpc: '2.0',
            id,
            result: toMcpToolResult(
              await ran.catch((error: unknown) =>
                failedToolResult(name, error),
              ),
            ),
          };
        const definition = DEFINITIONS_BY_NAME.get(name);
        if (!definition)
          return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
        const result = await callServedTool(
          route,
          { key: definition.key, name },
          args,
          context,
          onSent,
        );
        return { jsonrpc: '2.0', id, result: toMcpToolResult(result) };
      }
      default:
        return jsonRpcError(id, -32601, 'Method not found');
    }
  }

  function live(route: RegisteredRoute): boolean {
    return routes.get(route.routeId) === route;
  }

  function localCalls(route: RegisteredRoute): CanopyToolLocalCalls {
    return {
      list: async () => {
        await route.ready;
        return live(route) ? servedTools(route) : [];
      },
      call: async (key, rawArgs, context) => {
        await route.ready;
        const name = CANOPY_INJECTED_TOOL_REGISTRY[key].displayName;
        const signal = AbortSignal.any([
          route.revoked.signal,
          ...(route.signal ? [route.signal] : []),
          ...(context.signal ? [context.signal] : []),
        ]);
        try {
          route.admitCall?.();
        } catch (error) {
          return failedToolResult(name, error);
        }
        if (signal.aborted || !live(route)) return canopyToolUnavailable();
        return callServedTool(route, { key, name }, rawArgs, {
          ...context,
          signal,
        });
      },
    };
  }

  async function handleClaudeHook(
    route: RegisteredRoute,
    handler: CanopyToolClaudeHookHandler,
    payload: unknown,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    const parsed = ClaudeHookCallbackBodySchema.safeParse(payload);
    if (!parsed.success) {
      send(response, 400);
      return;
    }
    let reply: ClaudeHookReply | undefined;
    try {
      reply = await handler(
        {
          hookEventName: parsed.data.hookEventName,
          hookPayload: parsed.data.hookPayload,
        },
        signal,
      );
    } catch {
      send(response, signal.aborted || !live(route) ? 410 : 500);
      return;
    }
    if (signal.aborted || !live(route)) {
      send(response, 410);
      return;
    }
    if (reply === undefined) send(response, 200);
    else send(response, 200, reply);
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      request.headers.origin !== undefined ||
      (request.headers.host !== `${LOOPBACK_HOST}:${port}` &&
        request.headers.host !== `localhost:${port}`)
    ) {
      send(response, 403);
      return;
    }
    const match = request.url?.match(
      /^\/canopy-tools\/([0-9a-f-]{36})\/(mcp|hooks\/claude)$/,
    );
    const route = match ? routes.get(match[1]) : undefined;
    const hook = match?.[2] === 'hooks/claude';
    if (
      !route ||
      !bearerMatches(request.headers.authorization, route.token) ||
      (hook && !route.claudeHooks)
    ) {
      send(response, 401);
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      send(response, 405);
      return;
    }
    const aborted = new AbortController();
    inFlight.add(aborted);
    response.once('close', () => {
      inFlight.delete(aborted);
      if (!response.writableFinished) aborted.abort();
    });
    const body = await readBody(request, maxBodyBytes);
    if (body === null) {
      response.setHeader('connection', 'close');
      send(response, 413);
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      send(
        response,
        400,
        hook ? undefined : jsonRpcError(null, -32700, 'Parse error'),
      );
      return;
    }
    const signal = AbortSignal.any([
      aborted.signal,
      route.revoked.signal,
      ...(route.signal ? [route.signal] : []),
    ]);
    if (signal.aborted || !live(route)) {
      send(response, 410);
      return;
    }
    if (hook && route.claudeHooks) {
      await handleClaudeHook(
        route,
        route.claudeHooks,
        payload,
        response,
        signal,
      );
      return;
    }
    const onSent = (run: () => void): void => {
      response.once('finish', run);
    };
    if (isLongCall(payload)) {
      await streamReply(response, payload, () =>
        handleRpc(route, payload, signal, onSent),
      );
      return;
    }
    const reply = await handleRpc(route, payload, signal, onSent);
    if (signal.aborted || !live(route)) {
      send(response, 410);
      return;
    }
    if (reply === null) send(response, 202);
    else send(response, 200, reply);
  }

  function listen(listener: Server): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, LOOPBACK_HOST, () => {
        const address = listener.address();
        if (address === null || typeof address === 'string') {
          listener.close();
          reject(new Error('The Canopy tool server has no TCP address.'));
          return;
        }
        if (server !== listener) {
          listener.close();
          resolve();
          return;
        }
        port = address.port;
        resolve();
      });
    });
  }

  return {
    start: () => {
      if (!starting) {
        const listener = createServer((request, response) => {
          handle(request, response).catch(() => {
            if (!response.headersSent) send(response, 500);
            else response.end();
          });
        });
        server = listener;
        starting = listen(listener);
      }
      return starting;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        for (const route of routes.values()) route.revoked.abort();
        routes.clear();
        for (const controller of inFlight) controller.abort();
        inFlight.clear();
        const listener = server;
        server = undefined;
        starting = undefined;
        port = undefined;
        if (!listener?.listening) {
          resolve();
          return;
        }
        listener.closeAllConnections();
        listener.close(() => resolve());
      }),
    listening: () => port !== undefined,
    register: (route) => {
      if (port === undefined)
        throw new Error('The Canopy tool server is not listening.');
      const routeId = randomUUID();
      const token =
        route.access?.token ?? randomBytes(32).toString('base64url');
      const registered: RegisteredRoute = {
        ...route,
        routeId,
        token: Buffer.from(token, 'utf8'),
        revoked: new AbortController(),
      };
      routes.set(routeId, registered);
      const base = `http://${LOOPBACK_HOST}:${port}/canopy-tools/${routeId}`;
      return {
        routeId,
        url: `${base}/mcp`,
        authorization: `Bearer ${token}`,
        ...(route.claudeHooks && { hookUrl: `${base}/hooks/claude` }),
        local: localCalls(registered),
        close: () => {
          if (routes.get(routeId) === registered) routes.delete(routeId);
          registered.revoked.abort();
        },
      };
    },
  };
}
