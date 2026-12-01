import {
  agentActionCallEffect,
  isRetiredAgentActionType,
  agentActionToolResult,
  CHAT_HISTORY_ACTION_TYPES,
  type AgentActionToolKey,
  type AgentActionToolResult,
} from '@canopy/agent-actions';
import { CLOUD_CHAT_HISTORY_REFUSAL } from '@/lib/memory-sync/cloud-chat-history';
import {
  recordCloudMemoryRefusal,
  type CloudMemoryOperation,
} from '@/lib/memory-sync/cloud-memory-telemetry';
import { webAgentCoreSession } from './agent-core-session';
import type { CloudChatActorServiceOptions } from '@/lib/cloud/cloud-chat-actor';
import { isCloudAgentFeedEnabledForApiUser } from '@/lib/feature-flags/cloud-agent-feed';
import { isCloudAgentSettingsEnabledForApiUser } from '@/lib/feature-flags/cloud-agent-settings';
import { isAiGatewaySettingsAvailable } from '@/lib/model-gateway/settings-availability';
import { consumeMcpRateLimit } from '@/lib/mcp/google-calendar/rate-limit';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import { cloudAgentBackend } from './cloud-agent-backend';
import { createCloudChatWatcherPort } from './cloud-watchers/watcher-port';
import { webAgentActionCall, type WebAgentActionHost } from './host-context';
import {
  agentActionMcpToolReply,
  handleAgentActionMcpMessage,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_PARSE_ERROR,
  readAgentActionMcpToolCall,
  type AgentActionMcpSession,
  type JsonRpcResponse,
} from './mcp-server';
import {
  resolveAgentActionSessionContext,
  resolveAgentActionPrompter,
  resolveAgentActionTurnKey,
} from './session-context';
import { createWebFeedPort } from './web-feed-port';
import { createWebSettingsPort } from './web-settings-port';
import { createWebAgentActionSurface } from './web-host';
import {
  createWebMemoryPort,
  webMemoryReadsAvailable,
  webMemoryWritesAvailable,
} from './web-memory-port';
import {
  commitAgentActionReservation,
  createWebLimitsPort,
} from './web-limits-port';
import {
  createWebAgentActionReceipts,
  receiptPostOutcomes,
} from './web-receipt-store';

/** Largest JSON-RPC message accepted; agent action payloads are small. */
export const AGENT_ACTIONS_MCP_MAX_BODY_BYTES = 64 * 1024;
/** Requests one chat session may make per minute. */
const SESSION_REQUESTS_PER_MINUTE = 240;

const NOT_OWNER_TURN_MESSAGE =
  "Agent actions run only in turns the chat's owner sent. Nothing was read or changed.";
const PROMPTER_UNAVAILABLE_MESSAGE =
  'Who sent this turn is not known yet, so nothing was read or changed. Try the same call again.';

const TURN_UNAVAILABLE_MESSAGE =
  'The running turn could not be identified, so nothing was changed. Try the same call again.';

/**
 * The tool arguments with every id spelled canonically. Cloud chat, task,
 * project, and watcher ids are UUIDs, which the database matches in any
 * case; canonicalising each `…Id` / `…Ids` value once, here, makes every
 * comparison the actions make (a chat messaging itself, a watcher on its
 * own chat) see the id the database would.
 */
export function canonicalAgentActionArgs(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    return /Ids?$/.test(key) && isUuid(value) ? canonicalizeUuid(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalAgentActionArgs(entry, key));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([field, entry]) => [
        field,
        canonicalAgentActionArgs(entry, field),
      ]),
    );
  }
  return value;
}

/**
 * Whether a tool call only reads, by its classified effect. Anything else,
 * including an action type nothing classifies, may write under the running
 * turn's identity and runs only once Core has named that turn. A retired
 * action is only refused, so its refusal never waits on a running turn.
 */
export function isReadOnlyAgentActionCall(
  key: AgentActionToolKey,
  args: unknown,
): boolean {
  if (agentActionCallEffect(key, args) === 'read') return true;
  const action =
    key === 'dispatch_action' &&
    typeof args === 'object' &&
    args !== null &&
    'action' in args
      ? args.action
      : undefined;
  return (
    typeof action === 'object' &&
    action !== null &&
    'type' in action &&
    typeof action.type === 'string' &&
    isRetiredAgentActionType(action.type)
  );
}

/**
 * The agent surface session for one authenticated request. `memory` offers
 * the memory tools, `feed` the Feed tools and `settings` the account settings actions (with the AI
 * gateway reads when `aiGateway`); the caller evaluates the owner's rollout
 * flags.
 */
export function createAgentActionMcpSession(
  host: WebAgentActionHost,
  signal?: AbortSignal,
  options: {
    /**
     * Whether the cloud agent memory rollout and memory sync serve the chat's
     * owner, which offers the memory tools over their synced user memory
     * (CAN-6314).
     */
    readonly memory?: boolean;
    readonly memoryWrites?: boolean;
    readonly feed?: boolean;
    readonly settings?: { readonly aiGateway: boolean };
  } = {},
): AgentActionMcpSession {
  let prompterOnce: ReturnType<typeof resolveAgentActionPrompter> | undefined;
  const surface = createWebAgentActionSurface({
    backend: cloudAgentBackend,
    limits: createWebLimitsPort({
      userId: host.user.id,
    }),
    receipts: createWebAgentActionReceipts(),
    keepReservation: (owner, idempotencyKey) =>
      commitAgentActionReservation({ userId: owner.user.id, idempotencyKey }),
    postOutcomes: receiptPostOutcomes,
    watchers: createCloudChatWatcherPort(),
    brand: host.brand,
    ...(options.memory === true || options.memoryWrites === true
      ? {
          memory: createWebMemoryPort(),
          memoryReads: options.memory === true,
          memoryWrites: options.memoryWrites === true,
        }
      : {}),
    ...(options.feed === true ? { feed: createWebFeedPort() } : {}),
    ...(options.settings === undefined
      ? {}
      : {
          settings: createWebSettingsPort({
            aiGateway: options.settings.aiGateway,
          }),
        }),
    // A delegated child gets only what its grant allows (CAN-6302).
    ...(host.delegation === undefined
      ? {}
      : { delegatedChild: host.delegation.grant }),
    // The delegation tools (CAN-6301): DelegateTask and its controls for a
    // chat that may delegate, RequestSteering for a delegate.
    ...(host.managedDelegation
      ? {
          managedDelegation: {
            parentTools:
              host.delegation === undefined ||
              host.delegation.grant.nestedAllowed,
            requestSteering: host.delegation !== undefined,
          },
        }
      : {}),
  });
  return {
    brand: host.brand,
    tools: () => surface.toolDefinitions(),
    call: async (key, rawArgs, meta): Promise<AgentActionToolResult> => {
      const args = canonicalAgentActionArgs(rawArgs);
      // Memory saves replay at the web-core boundary, after live policy;
      // reads also reauthorize there. No surface receipt bypasses those gates.
      // The credential is the owner's. A turn someone the chat was shared
      // with sent must not borrow it, so every action checks the prompter,
      // including the delegation tools: a recipient can't start children. A
      // delegated child's turns come from its parent; its surface is
      // already restricted to its grant.
      const prompter = await (prompterOnce ??=
        resolveAgentActionPrompter(host));
      if (prompter !== 'owner' && prompter !== 'delegate') {
        const unavailable = prompter === 'unavailable';
        return agentActionToolResult({
          requestId: meta.toolUseId ?? '',
          ok: false,
          error: {
            code: unavailable
              ? 'surface_unavailable'
              : 'authorization_conflict',
            message: unavailable
              ? PROMPTER_UNAVAILABLE_MESSAGE
              : NOT_OWNER_TURN_MESSAGE,
            retryable: unavailable,
          },
        });
      }
      const identity = {
        ...meta,
        ...(signal === undefined ? {} : { signal }),
      };
      if (isReadOnlyAgentActionCall(key, args)) {
        // Reads compute no key and charge no bucket, so they carry no turn.
        return surface.execute(key, args, webAgentActionCall(host, identity));
      }
      const turnKey = await resolveAgentActionTurnKey(host);
      if (turnKey === null) {
        return agentActionToolResult({
          requestId: meta.toolUseId ?? '',
          ok: false,
          error: {
            code: 'surface_unavailable',
            message: TURN_UNAVAILABLE_MESSAGE,
            retryable: true,
          },
        });
      }
      return surface.execute(
        key,
        args,
        webAgentActionCall(host, { ...identity, turnKey }),
      );
    },
  };
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { jsonrpc: '2.0', id: null, error: { code, message } },
    { status, headers: { 'Cache-Control': 'no-store', ...headers } },
  );
}

/** Reads the body, or null once it passes the cap. */
async function readCappedBody(request: Request): Promise<string | null> {
  const body = request.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > AGENT_ACTIONS_MCP_MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * The agent-actions MCP endpoint over streamable HTTP, stateless: every POST
 * carries the session credential and is answered with one JSON body. No
 * session id is issued and no server stream is offered.
 */
export async function handleAgentActionMcpRequest(
  request: Request,
  options: CloudChatActorServiceOptions = {},
): Promise<Response> {
  const length = request.headers.get('content-length');
  if (length !== null && Number(length) > AGENT_ACTIONS_MCP_MAX_BODY_BYTES) {
    return jsonRpcErrorResponse(
      413,
      JSON_RPC_INVALID_REQUEST,
      'Request body too large.',
    );
  }
  const context = await resolveAgentActionSessionContext(request);
  if (!context.ok) {
    return jsonRpcErrorResponse(context.status, -32001, context.error);
  }
  const host = { ...context.host, after: options.after };
  const limit = consumeMcpRateLimit(
    `agent-actions:${host.chat.coreAgentSessionId}`,
    SESSION_REQUESTS_PER_MINUTE,
  );
  if (limit.limited) {
    return jsonRpcErrorResponse(429, -32029, 'Rate limit exceeded.', {
      'Retry-After': String(limit.retryAfterSeconds),
    });
  }
  const raw = await readCappedBody(request);
  if (raw === null) {
    return jsonRpcErrorResponse(
      413,
      JSON_RPC_INVALID_REQUEST,
      'Request body too large.',
    );
  }
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return jsonRpcErrorResponse(400, JSON_RPC_PARSE_ERROR, 'Invalid JSON.');
  }
  // Earlier-chat retrieval has a standing refusal. Answer its calls before the
  // memory admission below, which reads the calling chat from Core.
  const historyRefusal = chatHistoryRefusal(message);
  if (historyRefusal !== null)
    return Response.json(historyRefusal, {
      headers: { 'Cache-Control': 'no-store' },
    });
  const memoryAdmissionStarted = performance.now();
  const [memory, memoryWrites, feed, settings] = await Promise.all([
    // One admission path supplies account and trusted chat-kind targeting.
    webMemoryReadsAvailable(host),
    webMemoryWritesAvailable(host),
    isCloudAgentFeedEnabledForApiUser(host.user),
    cloudAgentSettingsFor(host.user),
  ]);
  await countFilteredMemoryAttempt(
    message,
    host,
    memory,
    memoryWrites,
    memoryAdmissionStarted,
  );
  const response = await handleAgentActionMcpMessage(
    message,
    createAgentActionMcpSession(host, request.signal, {
      memory,
      memoryWrites,
      feed,
      ...(settings === null ? {} : { settings }),
    }),
  );
  if (response === null) {
    return new Response(null, {
      status: 202,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  return Response.json(response, { headers: { 'Cache-Control': 'no-store' } });
}

function recordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CHAT_HISTORY_TYPES: ReadonlySet<string> = new Set(
  CHAT_HISTORY_ACTION_TYPES,
);

/**
 * The refusal of a SearchChats, ReadChatExcerpt or chat.history.* dispatch
 * call while earlier-chat retrieval is refused (CAN-5640), or null for any
 * other message. It reads nothing: the session no longer offers these tools,
 * and the web core refuses the same calls with the same payload.
 */
function chatHistoryRefusal(message: unknown): JsonRpcResponse | null {
  const call = readAgentActionMcpToolCall(message);
  if (call === null) return null;
  const action =
    call.key === 'dispatch_action' && recordObject(call.args)
      ? call.args.action
      : undefined;
  if (
    call.key !== 'search_chats' &&
    call.key !== 'read_chat_excerpt' &&
    !(
      recordObject(action) &&
      typeof action.type === 'string' &&
      CHAT_HISTORY_TYPES.has(action.type)
    )
  )
    return null;
  return agentActionMcpToolReply(
    call.id,
    agentActionToolResult({
      requestId: call.toolUseId ?? '',
      ok: false,
      error: {
        code: 'missing_capability',
        message: CLOUD_CHAT_HISTORY_REFUSAL.message,
      },
      result: {
        refusal: {
          kind: CLOUD_CHAT_HISTORY_REFUSAL.kind,
          code: CLOUD_CHAT_HISTORY_REFUSAL.code ?? null,
        },
      },
    }),
  );
}

/** Classify counts only; validation and authorization remain with the surface. */
async function countFilteredMemoryAttempt(
  message: unknown,
  host: WebAgentActionHost,
  reads: boolean,
  writes: boolean,
  started: number,
): Promise<void> {
  if (
    !recordObject(message) ||
    message.method !== 'tools/call' ||
    !recordObject(message.params)
  )
    return;
  const params = message.params;
  const args = params.arguments;
  const payload =
    params.name === 'DispatchAction' && recordObject(args) ? args.action : args;
  const type =
    params.name === 'DispatchAction' && recordObject(payload)
      ? payload.type
      : params.name;
  const operation: CloudMemoryOperation | null =
    type === 'SearchMemory' || type === 'memory.search'
      ? 'search'
      : type === 'ReadMemory' || type === 'memory.read'
        ? 'read'
        : type === 'SaveMemory' || type === 'memory.save'
          ? 'save'
          : null;
  if (operation === null || (operation === 'save' ? writes : reads)) return;
  const text = recordObject(payload)
    ? payload[operation === 'search' ? 'query' : 'text']
    : undefined;
  try {
    await recordCloudMemoryRefusal({
      operation,
      started,
      session: await webAgentCoreSession(host),
      scope: host.scope,
      inputBytes:
        operation !== 'read' && typeof text === 'string'
          ? Buffer.byteLength(text)
          : 0,
    });
  } catch {
    // Telemetry never changes the MCP refusal, including during identity outages.
  }
}

/**
 * The settings actions the chat owner gets (CAN-6315), or null while the
 * rollout flag is off. The AI gateway reads use the same gate as the web AI
 * gateway pages: the settings flag, or a Personal gateway already saved.
 */
async function cloudAgentSettingsFor(
  user: WebAgentActionHost['user'],
): Promise<{ aiGateway: boolean } | null> {
  if (!(await isCloudAgentSettingsEnabledForApiUser(user))) return null;
  return { aiGateway: await isAiGatewaySettingsAvailable(user) };
}

/** GET and DELETE: this stateless server offers no stream or session. */
export function agentActionMcpMethodNotAllowed(): Response {
  return new Response(null, {
    status: 405,
    headers: { Allow: 'POST', 'Cache-Control': 'no-store' },
  });
}
