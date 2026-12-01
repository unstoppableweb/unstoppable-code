import { createHash } from 'node:crypto';
import {
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
} from '@modelcontextprotocol/server';
import type {
  ExternalAgentPendingAction,
  ExternalAgentToolResult,
  ExternalAgentWaitingAction,
} from '@canopy/protocol/external-agents';
import {
  Prisma,
  type AgentPendingAction,
  type AgentPendingActionStatus,
} from '../../../../generated/client';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { isCanonicalUuid, type OAuthDb } from '@/lib/oauth-server/contract';
import {
  lockAndLoadAgentConnection,
  type LockedAgentConnection,
} from '@/lib/oauth-server/connection-lock';
import { recordConnectionEvent } from '@/lib/oauth-server/audit-events';
import { canonicalJson } from '../audit';
import { findServerTool, gateTool } from '../policy-gate';
import { loadMcpConnectionContext } from '../connection-context';
import { MCP_TOOL_REGISTRY } from '../registry';
import {
  toolError,
  toolErrorResult,
  type McpToolResult,
  type ToolError,
} from '../tool-errors';
import type { ServerAuthorizedToolContext, ToolDefinition } from '../types';
import {
  CLASS,
  ERROR_KIND,
  RETRY,
  STATUS,
  DECISION_WINDOW_MS,
  OUTCOME_RETENTION_MS,
  TOMBSTONE_RETENTION_MS,
  MAX_OPEN_ACTIONS,
  MAX_JSON_BYTES,
  CONFIRMATION_WAIT_MS,
  completeResult,
  storedResult,
  jsonObject,
  isRecord,
  resolvedAction,
  withShareUrlFields,
} from './values';

export type ConfirmationWireResult = CallToolResult | InputRequiredResult;

const log = loggerFor('mcp-confirmation');
const ACTION_INCLUDE = {
  agentConnection: {
    include: {
      user: { select: { externalId: true } },
      oauthClient: { select: { clientId: true } },
    },
  },
} satisfies Prisma.AgentPendingActionInclude;
type ActionRecord = Prisma.AgentPendingActionGetPayload<{
  include: typeof ACTION_INCLUDE;
}>;
type BrowserResult =
  | { ok: true; value: ExternalAgentPendingAction }
  | { ok: false; error: 'not_found' | 'conflict' | 'expired' };
type BrowserRead = {
  userId: number;
  pendingActionId: string;
  registry?: readonly ToolDefinition[];
  now?: Date;
};
type BrowserDecision = BrowserRead & {
  sessionId: number;
  decision: 'confirm' | 'decline';
  waitMs?: number;
};
export type ConfirmationCall = {
  tool: ToolDefinition;
  context: ServerAuthorizedToolContext;
  rawArguments: unknown;
  origin: string;
  /** The connection brand's product name, for the text the agent shows. */
  productName: string;
  requestState?: unknown;
  inputResponses?: unknown;
  urlElicitation: boolean;
  waitMs?: number;
};
export type ConfirmationDependencies = {
  db?: typeof prisma;
  loadContext?: typeof loadMcpConnectionContext;
  /** Fault injection before the outcome transaction; never causes a service retry. */
  beforePersistOutcome?: (
    pendingActionId: string,
    result: ExternalAgentToolResult,
  ) => Promise<void>;
};

function required(
  tool: ToolDefinition,
  context: ServerAuthorizedToolContext,
  input: Record<string, unknown>,
): boolean {
  return (
    tool.access !== 'read' &&
    tool.confirmation !== null &&
    (tool.confirmation.class === 'destructive' ||
      tool.confirmation.askFirstFields?.some(
        (field) => input[field] !== undefined,
      ) === true ||
      context.policy.confirmation[tool.confirmation.class] === 'ask_first')
  );
}
function unavailableResult(): McpToolResult {
  return toolErrorResult(
    toolError('inactive', 'This connection can no longer perform this action.'),
  );
}
function errorForGate(
  tool: ToolDefinition,
  context: ServerAuthorizedToolContext,
): ToolError | null {
  if (context.connection.status === 'paused')
    return toolError(
      'connection_paused',
      'Resume this connection before calling its tools.',
    );
  const gate = gateTool(
    tool,
    context.policy,
    context.server,
    context.openFeatureGates,
  );
  return gate.allowed
    ? null
    : toolError(
        'tool_disabled',
        'This tool is no longer available to this connection.',
      );
}
type Checked =
  | {
      ok: true;
      value: Record<string, unknown>;
      resolvedTargets: { resourceKind: string; displayName: string }[];
    }
  | { ok: false; error: ToolError };
/**
 * The gate, input and readiness checks without the tool's prepare. Only these
 * run under a connection lock: prepare can read the host, which may outlast
 * the transaction.
 */
function admitted(
  tool: ToolDefinition,
  args: unknown,
  context: ServerAuthorizedToolContext,
): Checked {
  const denied = errorForGate(tool, context);
  if (denied) return { ok: false, error: denied };
  const parsed = tool.parseInput(args);
  if (!parsed.ok) return parsed;
  if (
    tool.confirmation !== null &&
    (!tool.prepare || (!tool.reconcile && tool.idempotency !== 'inherent'))
  )
    return {
      ok: false,
      error: toolError(
        'failed_precondition',
        'This tool is not ready for confirmation.',
      ),
    };
  return { ok: true, value: parsed.value, resolvedTargets: [] };
}
async function prepared(
  tool: ToolDefinition,
  args: unknown,
  context: ServerAuthorizedToolContext,
): Promise<Checked> {
  const admission = admitted(tool, args, context);
  if (!admission.ok || !tool.prepare) return admission;
  try {
    const result = await tool.prepare(admission.value, context);
    return result.ok
      ? {
          ok: true,
          value: admission.value,
          resolvedTargets: result.resolvedTargets,
        }
      : result;
  } catch {
    return {
      ok: false,
      error: toolError('internal_error', 'The action could not be prepared.'),
    };
  }
}
async function authorizedCollection(
  tool: ToolDefinition,
  args: unknown,
  context: ServerAuthorizedToolContext,
): ReturnType<typeof prepared> {
  if (!tool.authorizeCollection) return prepared(tool, args, context);
  const denied = errorForGate(tool, context);
  if (denied) return { ok: false, error: denied };
  const parsed = tool.parseInput(args);
  if (!parsed.ok) return parsed;
  try {
    const checked = await tool.authorizeCollection(parsed.value, context);
    return checked.ok
      ? { ok: true, value: parsed.value, resolvedTargets: [] }
      : checked;
  } catch {
    return {
      ok: false,
      error: toolError('internal_error', 'The action could not be prepared.'),
    };
  }
}
/** A keyed decision stays expired for its key; an unkeyed one for its request state. */
function expiredResult(keyed: boolean): McpToolResult {
  return toolErrorResult(
    toolError(
      'confirmation_expired',
      `The confirmation request has expired. Check the current state, then call again ${keyed ? 'with a new idempotency key' : 'without the expired request state'} to request a new confirmation.`,
    ),
  );
}
function declinedResult(): McpToolResult {
  return toolErrorResult(
    toolError(
      'confirmation_declined',
      'The confirmation request was declined.',
    ),
  );
}
function timeoutResult(tool: ToolDefinition): McpToolResult {
  return toolErrorResult(
    toolError(
      'deadline_exceeded',
      'The confirmed action has not produced a durable result yet.',
      { keyedMutation: tool.idempotency === 'keyed' },
    ),
  );
}
function stateError(): McpToolResult {
  return toolErrorResult(
    toolError(
      'invalid_argument',
      'The confirmation state does not match this call.',
    ),
  );
}
function hash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
function terminal(row: AgentPendingAction): boolean {
  return row.status !== 'PENDING' && row.status !== 'CONFIRMED';
}
function retainedOutcome(
  row: AgentPendingAction,
  now: Date,
): ExternalAgentToolResult | null {
  return row.outcomeExpiresAt && row.outcomeExpiresAt > now
    ? storedResult(row.outcome)
    : null;
}
function waitLimit(ms: number | undefined): number {
  return Math.max(
    0,
    Math.min(ms ?? CONFIRMATION_WAIT_MS, CONFIRMATION_WAIT_MS),
  );
}
async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** All lifecycle writers acquire the connection lock before authoritative reads. */
export function createConfirmationService(
  dependencies: ConfirmationDependencies = {},
): {
  handleConfirmedToolCall: (
    input: ConfirmationCall,
  ) => Promise<ConfirmationWireResult>;
  readPendingActionForBrowser: (input: BrowserRead) => Promise<BrowserResult>;
  decidePendingActionForBrowser: (
    input: BrowserDecision,
  ) => Promise<BrowserResult>;
  listWaitingActions: (input: {
    userId: number;
    connectionId?: number;
    registry?: readonly ToolDefinition[];
    now?: Date;
  }) => Promise<ExternalAgentWaitingAction[]>;
  countWaitingActions: (input: {
    userId: number;
    now?: Date;
  }) => Promise<number>;
  expirePendingActionsDue: (now?: Date) => Promise<number>;
  scrubPendingActionOutcomes: (now?: Date) => Promise<number>;
} {
  const db = dependencies.db ?? prisma;
  const loadContext = dependencies.loadContext ?? loadMcpConnectionContext;

  async function audit(
    tx: OAuthDb,
    connection: LockedAgentConnection,
    row: AgentPendingAction,
    source?: 'person' | 'client' | 'system',
  ): Promise<void> {
    await recordConnectionEvent(tx, {
      agentConnectionId: connection.id,
      eventType:
        source === undefined
          ? 'PENDING_ACTION_CREATED'
          : 'PENDING_ACTION_TRANSITION',
      revision: connection.revision,
      toolName: row.toolName,
      details: {
        userId: connection.user.externalId,
        clientId: connection.oauthClient.clientId,
        pendingActionId: row.externalId,
        pendingActionStatus: STATUS[row.status],
        ...(source === undefined ? {} : { decisionSource: source }),
        outcomeCode: storedResult(row.outcome)?.isError
          ? errorKind(row.outcome)
          : 'ok',
      },
    });
  }
  function errorKind(value: unknown): ToolError['kind'] {
    const kind = storedResult(value)?.structuredContent.kind;
    switch (kind) {
      case 'invalid_argument':
      case 'unauthenticated':
      case 'permission_denied':
      case 'not_found':
      case 'already_exists':
      case 'conflict':
      case 'failed_precondition':
      case 'capability_unavailable':
      case 'cancelled':
      case 'deadline_exceeded':
      case 'unavailable':
      case 'resource_exhausted':
      case 'internal':
        return kind;
      default:
        return 'internal';
    }
  }
  async function transition(
    tx: OAuthDb,
    connection: LockedAgentConnection,
    row: AgentPendingAction,
    status: AgentPendingActionStatus,
    result: McpToolResult,
    now: Date,
    source: 'person' | 'client' | 'system',
    decision?: { userId: number; sessionId: number },
  ): Promise<AgentPendingAction> {
    const outcome = completeResult(result);
    const kind = outcome.isError ? errorKind(outcome) : null;
    const retry = outcome.structuredContent.retry;
    const updated = await tx.agentPendingAction.update({
      where: { id: row.id },
      data: {
        status,
        terminalAt: now,
        outcomeExpiresAt: new Date(now.getTime() + OUTCOME_RETENTION_MS),
        outcome: jsonObject(outcome),
        outcomeErrorKind: kind === null ? null : ERROR_KIND[kind],
        retryAdvice:
          retry === 'never' ||
          retry === 'same_request' ||
          retry === 'same_idempotency_key' ||
          retry === 'after_refresh'
            ? RETRY[retry]
            : null,
        ...(decision
          ? {
              decidingUserId: decision.userId,
              decidingSessionId: decision.sessionId,
            }
          : {}),
      },
    });
    await audit(tx, connection, updated, source);
    return updated;
  }
  async function lifecycle(
    tx: OAuthDb,
    connection: LockedAgentConnection,
    row: AgentPendingAction,
    now: Date,
  ): Promise<AgentPendingAction> {
    if (row.status === 'PENDING' && row.decisionExpiresAt <= now)
      return transition(
        tx,
        connection,
        row,
        'EXPIRED',
        expiredResult(row.idempotencyKeyHash !== null),
        now,
        'system',
      );
    if (
      terminal(row) &&
      row.outcomeExpiresAt !== null &&
      row.outcomeExpiresAt <= now &&
      (row.arguments !== null || row.outcome !== null)
    ) {
      return tx.agentPendingAction.update({
        where: { id: row.id },
        data: { arguments: Prisma.DbNull, outcome: Prisma.DbNull },
      });
    }
    return row;
  }
  async function fresh(
    row: AgentPendingAction,
    registry: readonly ToolDefinition[],
    now: Date,
    tx?: OAuthDb,
    check: 'prepare' | 'collection' | 'admission' = 'prepare',
  ): Promise<
    | {
        ok: true;
        context: ServerAuthorizedToolContext;
        tool: ToolDefinition;
        value: Record<string, unknown>;
        resolvedTargets: { resourceKind: string; displayName: string }[];
      }
    | { ok: false; result: McpToolResult }
  > {
    const loadedContext = await loadContext(
      row.agentConnectionId,
      registry,
      now,
      tx ?? db,
    );
    if (loadedContext === null)
      return { ok: false, result: unavailableResult() };
    const context = { ...loadedContext };
    if (tx === undefined) delete context.db;
    const tool = findServerTool(registry, context.server, row.toolName);
    if (
      !tool ||
      tool.confirmation === null ||
      CLASS[tool.confirmation.class] !== row.confirmationClass
    )
      return {
        ok: false,
        result: toolErrorResult(
          toolError(
            'tool_disabled',
            'This tool is no longer available to this connection.',
          ),
        ),
      };
    const checked =
      check === 'admission'
        ? admitted(tool, row.arguments, context)
        : await (check === 'collection' ? authorizedCollection : prepared)(
            tool,
            row.arguments,
            context,
          );
    if (!checked.ok)
      return { ok: false, result: toolErrorResult(checked.error) };
    if (hash(canonicalJson(checked.value)) !== row.argumentHash)
      return { ok: false, result: stateError() };
    return { ...checked, context, tool };
  }
  async function persistOutcome(
    row: AgentPendingAction,
    result: McpToolResult,
    now: Date,
  ): Promise<void> {
    const bounded = completeResult(result);
    await dependencies.beforePersistOutcome?.(row.externalId, bounded);
    await db.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(
        tx,
        row.agentConnectionId,
      );
      if (!connection) return;
      const current = await tx.agentPendingAction.findUnique({
        where: { id: row.id },
      });
      if (current?.status !== 'CONFIRMED') return;
      await transition(
        tx,
        connection,
        current,
        bounded.isError ? 'FAILED' : 'EXECUTED',
        bounded,
        now,
        'system',
      );
    });
  }
  async function execute(
    row: AgentPendingAction,
    registry: readonly ToolDefinition[],
    now: Date,
  ): Promise<void> {
    // No handler runs inside a claim transaction. The durable claim is the only
    // execution instruction; no retry path below ever calls this function.
    let result: McpToolResult;
    try {
      const checked = await fresh(row, registry, now);
      result = checked.ok
        ? await checked.tool.handler(checked.value, {
            ...checked.context,
            confirmation: { pendingActionId: row.externalId },
          })
        : checked.result;
    } catch {
      result = toolErrorResult(
        toolError('internal_error', 'The action could not be completed.'),
      );
    }
    try {
      await persistOutcome(row, result, new Date());
    } catch {
      log.error('Confirmed action outcome persistence failed', {
        pendingActionId: row.externalId,
      });
    }
  }

  async function loadRow(
    externalId: string,
    now: Date,
  ): Promise<AgentPendingAction | null> {
    const found = await db.agentPendingAction.findUnique({
      where: { externalId },
    });
    if (!found) return null;
    return db.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(
        tx,
        found.agentConnectionId,
      );
      if (!connection) return null;
      const row = await tx.agentPendingAction.findUnique({
        where: { id: found.id },
      });
      return row ? lifecycle(tx, connection, row, now) : null;
    });
  }
  async function reconcile(
    row: AgentPendingAction,
    registry: readonly ToolDefinition[],
    now: Date,
  ): Promise<AgentPendingAction> {
    if (row.status !== 'CONFIRMED') return row;
    if (!registry.some((tool) => tool.name === row.toolName && tool.reconcile))
      return row;
    // The effect may already have removed the target that prepare resolves.
    const checked = await fresh(row, registry, now, undefined, 'collection');
    if (!checked.ok || !checked.tool.reconcile) return row;
    try {
      const result = await checked.tool.reconcile(checked.value, {
        ...checked.context,
        confirmation: { pendingActionId: row.externalId },
      });
      if (result !== null) {
        await persistOutcome(row, result, now);
        return (await loadRow(row.externalId, now)) ?? row;
      }
    } catch {
      /* Unknown completion is not permission to execute again. */
    }
    return row;
  }
  async function poll(
    row: AgentPendingAction,
    registry: readonly ToolDefinition[],
    ms: number,
    now?: Date,
  ): Promise<AgentPendingAction> {
    const end = Date.now() + ms;
    let current = row;
    while (true) {
      current = await reconcile(current, registry, now ?? new Date());
      if (terminal(current) || Date.now() >= end) return current;
      await sleep(Math.min(100, Math.max(0, end - Date.now())));
      const loaded = await loadRow(row.externalId, now ?? new Date());
      if (!loaded) return current;
      current = loaded;
    }
  }
  function confirmationResponse(
    row: AgentPendingAction,
    origin: string,
    productName: string,
    capable: boolean,
    accepted: boolean,
  ): ConfirmationWireResult {
    const url = `${origin}/account/external-agents/confirm/${row.externalId}`;
    if (capable)
      return inputRequired({
        ...(accepted
          ? {}
          : {
              inputRequests: {
                confirm: inputRequired.elicitUrl({
                  url,
                  message: `Confirm this action in ${productName}.`,
                }),
              },
            }),
        requestState: row.externalId,
      });
    const message = `Confirm this action in ${productName} within ${DECISION_WINDOW_MS / 60_000} minutes: open ${url}, then retry the same call with unchanged arguments.`;
    return {
      resultType: 'complete',
      ...toolErrorResult({
        ...toolError('confirmation_required', message),
        pendingActionId: row.externalId,
        confirmationUrl: url,
        expiresAt: row.decisionExpiresAt.toISOString(),
      }),
    };
  }
  async function collectLocked(
    tx: OAuthDb,
    connection: LockedAgentConnection,
    row: AgentPendingAction,
    context: ServerAuthorizedToolContext,
    tool: ToolDefinition,
    hasState: boolean,
    now: Date,
  ): Promise<McpToolResult> {
    const updated = await lifecycle(tx, connection, row, now);
    const outcome = retainedOutcome(updated, now);
    if (!outcome) return expiredResult(tool.idempotency === 'keyed');
    const checked = await fresh(
      updated,
      context.registry,
      now,
      tx,
      'collection',
    );
    if (!checked.ok) return checked.result;
    if (
      !hasState &&
      tool.idempotency !== 'keyed' &&
      updated.outcomeCollectedAt !== null
    )
      return toolErrorResult(
        toolError(
          'conflict',
          'This confirmation outcome was already collected.',
        ),
      );
    if (!hasState && updated.outcomeCollectedAt === null)
      await tx.agentPendingAction.update({
        where: { id: row.id },
        data: { outcomeCollectedAt: now },
      });
    return {
      ...outcome,
      structuredContent: withShareUrlFields(
        outcome.structuredContent,
        context.origin,
      ),
    };
  }
  async function collect(
    row: AgentPendingAction,
    context: ServerAuthorizedToolContext,
    tool: ToolDefinition,
    hasState: boolean,
    now: Date,
  ): Promise<ConfirmationWireResult> {
    return db.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(
        tx,
        context.connection.id,
      );
      if (!connection) return unavailableResult();
      const current = await tx.agentPendingAction.findUnique({
        where: { id: row.id },
      });
      if (!current) return stateError();
      return collectLocked(
        tx,
        connection,
        current,
        context,
        tool,
        hasState,
        now,
      );
    });
  }

  /**
   * Only retained terminal outcomes, and confirmed actions settled by
   * reconcile, may bypass target-dependent preparation.
   */
  async function collectRecordedOutcome(
    input: ConfirmationCall,
    hasState: boolean,
  ): Promise<ConfirmationWireResult | null> {
    const { tool, context } = input;
    const denied = errorForGate(tool, context);
    if (denied) return toolErrorResult(denied);
    const parsed = tool.parseInput(input.rawArguments);
    if (!parsed.ok) return toolErrorResult(parsed.error);
    const canonical = canonicalJson(parsed.value);
    // The ordinary path below reports the existing bounded-argument error.
    if (Buffer.byteLength(canonical, 'utf8') > MAX_JSON_BYTES) return null;
    const argumentHash = hash(canonical);
    const selected:
      | { result: McpToolResult }
      | { confirmed: AgentPendingAction }
      | null = await db.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(
        tx,
        context.connection.id,
      );
      if (!connection) return { result: unavailableResult() };
      let row: AgentPendingAction | null;
      if (hasState) {
        const state = input.requestState;
        if (typeof state !== 'string') return { result: stateError() };
        row = await tx.agentPendingAction.findUnique({
          where: { externalId: state },
        });
        if (
          !row ||
          row.agentConnectionId !== connection.id ||
          row.toolName !== tool.name ||
          row.argumentHash !== argumentHash
        )
          return { result: stateError() };
      } else {
        const key = parsed.value.idempotencyKey;
        if (tool.idempotency === 'keyed') {
          if (typeof key !== 'string' || key.length === 0) return null;
          row = await tx.agentPendingAction.findFirst({
            where: {
              agentConnectionId: connection.id,
              toolName: tool.name,
              idempotencyKeyHash: hash(key),
            },
          });
          if (!row || row.argumentHash !== argumentHash) return null;
        } else {
          // Match ordinary selection: an open call takes priority over an
          // older, uncollected terminal outcome with identical arguments.
          const open = await tx.agentPendingAction.findFirst({
            where: {
              agentConnectionId: connection.id,
              toolName: tool.name,
              argumentHash,
              status: { in: ['PENDING', 'CONFIRMED'] },
            },
          });
          if (open)
            return open.status === 'CONFIRMED' ? { confirmed: open } : null;
          row = await tx.agentPendingAction.findFirst({
            where: {
              agentConnectionId: connection.id,
              toolName: tool.name,
              argumentHash,
              status: { in: ['EXECUTED', 'FAILED', 'DECLINED', 'EXPIRED'] },
              outcomeExpiresAt: { gt: context.now },
              outcomeCollectedAt: null,
            },
            orderBy: [{ terminalAt: 'desc' }, { id: 'desc' }],
          });
        }
      }
      // The effect may have run before its outcome was saved; only reconcile
      // can settle it, and it must not wait on the removed target.
      if (row?.status === 'CONFIRMED') return { confirmed: row };
      if (!row || !terminal(row) || !retainedOutcome(row, context.now))
        return null;
      return {
        result: await collectLocked(
          tx,
          connection,
          row,
          context,
          tool,
          hasState,
          context.now,
        ),
      };
    });
    if (selected === null) return null;
    if ('result' in selected) return selected.result;
    const row = await poll(
      selected.confirmed,
      context.registry,
      waitLimit(input.waitMs),
    );
    if (terminal(row)) return collect(row, context, tool, hasState, new Date());
    return timeoutResult(tool);
  }

  async function handleConfirmedToolCall(
    input: ConfirmationCall,
  ): Promise<ConfirmationWireResult> {
    const { tool, context } = input;
    const hasState = input.requestState !== undefined;
    if (
      hasState &&
      (typeof input.requestState !== 'string' ||
        !isCanonicalUuid(input.requestState))
    )
      return stateError();
    let responseAction: 'accept' | 'decline' | 'cancel' | undefined;
    if (input.inputResponses !== undefined) {
      if (
        !hasState ||
        !isRecord(input.inputResponses) ||
        Object.keys(input.inputResponses).some((key) => key !== 'confirm')
      )
        return stateError();
      const response = input.inputResponses.confirm;
      if (response !== undefined) {
        if (
          !isRecord(response) ||
          Object.keys(response).some((key) => key !== 'action') ||
          (response.action !== 'accept' &&
            response.action !== 'decline' &&
            response.action !== 'cancel')
        )
          return stateError();
        responseAction = response.action;
      }
    }
    if (tool.authorizeCollection) {
      const outcome = await collectRecordedOutcome(input, hasState);
      if (outcome !== null) return outcome;
    }
    const checked = await prepared(tool, input.rawArguments, context);
    if (!checked.ok) return toolErrorResult(checked.error);
    const canonical = canonicalJson(checked.value);
    if (Buffer.byteLength(canonical, 'utf8') > MAX_JSON_BYTES)
      return toolErrorResult(
        toolError(
          'resource_exhausted',
          'The arguments are larger than this server accepts.',
        ),
      );
    const argumentHash = hash(canonical);
    const key = checked.value.idempotencyKey;
    if (
      tool.idempotency === 'keyed' &&
      (typeof key !== 'string' || key.length === 0)
    )
      return toolErrorResult(
        toolError('invalid_argument', 'This action needs an idempotency key.'),
      );
    const keyHash =
      tool.idempotency === 'keyed' && typeof key === 'string'
        ? hash(key)
        : null;
    if (!hasState && (tool.access === 'read' || tool.confirmation === null))
      return tool.handler(checked.value, context);
    const selection:
      | { row: AgentPendingAction }
      | { result: McpToolResult }
      | {
          execute: {
            tool: ToolDefinition;
            context: ServerAuthorizedToolContext;
          };
        } = await db.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(
        tx,
        context.connection.id,
      );
      if (!connection) return { result: unavailableResult() };
      const currentContext = await loadContext(
        connection.id,
        context.registry,
        context.now,
        tx,
      );
      if (!currentContext) return { result: unavailableResult() };
      const currentTool = findServerTool(
        context.registry,
        currentContext.server,
        tool.name,
      );
      if (!currentTool)
        return {
          result: toolErrorResult(
            toolError(
              'tool_disabled',
              'This tool is no longer available to this connection.',
            ),
          ),
        };
      // The full prepare already ran above, outside the lock.
      const currentCheck = admitted(currentTool, checked.value, currentContext);
      if (!currentCheck.ok)
        return { result: toolErrorResult(currentCheck.error) };
      if (hasState) {
        const state = input.requestState;
        if (typeof state !== 'string') return { result: stateError() };
        const row = await tx.agentPendingAction.findUnique({
          where: { externalId: state },
        });
        if (
          !row ||
          row.agentConnectionId !== connection.id ||
          row.toolName !== tool.name ||
          row.argumentHash !== argumentHash
        )
          return { result: stateError() };
        return { row: await lifecycle(tx, connection, row, context.now) };
      }
      // Expiry materialization and cap counting share the same connection lock.
      const due = await tx.agentPendingAction.findMany({
        where: {
          agentConnectionId: connection.id,
          status: 'PENDING',
          decisionExpiresAt: { lte: context.now },
        },
      });
      for (const row of due) await lifecycle(tx, connection, row, context.now);
      if (keyHash !== null) {
        const keyed = await tx.agentPendingAction.findFirst({
          where: {
            agentConnectionId: connection.id,
            toolName: tool.name,
            idempotencyKeyHash: keyHash,
          },
        });
        if (keyed) {
          if (keyed.argumentHash !== argumentHash)
            return {
              result: toolErrorResult(
                toolError(
                  'idempotency_conflict',
                  'This idempotency key was used with different arguments.',
                ),
              ),
            };
          const current = await lifecycle(tx, connection, keyed, context.now);
          // A keyed action is never run again once its outcome is scrubbed.
          if (terminal(current) && !retainedOutcome(current, context.now))
            return {
              result: toolErrorResult(
                toolError(
                  'conflict',
                  'This idempotency key was already used. Check the current state before trying again.',
                ),
              ),
            };
          return { row: current };
        }
      }
      const open = await tx.agentPendingAction.findFirst({
        where: {
          agentConnectionId: connection.id,
          toolName: tool.name,
          argumentHash,
          status: { in: ['PENDING', 'CONFIRMED'] },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      if (open) return { row: open };
      const retained = await tx.agentPendingAction.findFirst({
        where: {
          agentConnectionId: connection.id,
          toolName: tool.name,
          argumentHash,
          status: { in: ['EXECUTED', 'FAILED', 'DECLINED', 'EXPIRED'] },
          outcomeExpiresAt: { gt: context.now },
          outcomeCollectedAt: null,
        },
        orderBy: [{ terminalAt: 'desc' }, { id: 'desc' }],
      });
      if (retained)
        return {
          result: await collectLocked(
            tx,
            connection,
            retained,
            currentContext,
            currentTool,
            false,
            context.now,
          ),
        };
      // A policy edit from Ask first to Act must not bypass an already
      // pending/confirmed/collectable call and accidentally execute it again.
      // Only an actually new call may take the ordinary Act service path.
      if (!required(currentTool, currentContext, checked.value))
        return { execute: { tool: currentTool, context: currentContext } };
      const count = await tx.agentPendingAction.count({
        where: {
          agentConnectionId: connection.id,
          status: { in: ['PENDING', 'CONFIRMED'] },
        },
      });
      if (count >= MAX_OPEN_ACTIONS)
        return {
          result: toolErrorResult(
            toolError(
              'resource_exhausted',
              'This connection already has five actions waiting for a decision or result.',
            ),
          ),
        };
      if (currentTool.confirmation === null) return { result: stateError() };
      const row = await tx.agentPendingAction.create({
        data: {
          agentConnectionId: connection.id,
          toolName: tool.name,
          confirmationClass: CLASS[currentTool.confirmation.class],
          arguments: jsonObject(checked.value),
          argumentHash,
          idempotencyKeyHash: keyHash,
          connectionRevision: connection.revision,
          decisionExpiresAt: new Date(
            context.now.getTime() + DECISION_WINDOW_MS,
          ),
          createdAt: context.now,
        },
      });
      await audit(tx, connection, row);
      return { row };
    });
    if ('result' in selection) return selection.result;
    if ('execute' in selection) {
      const executionContext = { ...selection.execute.context };
      delete executionContext.db;
      return selection.execute.tool.handler(checked.value, executionContext);
    }
    let row = selection.row;
    if (responseAction === 'decline' && row.status === 'PENDING') {
      row = await db.$transaction(async (tx) => {
        const connection = await lockAndLoadAgentConnection(
          tx,
          row.agentConnectionId,
        );
        const current = await tx.agentPendingAction.findUnique({
          where: { id: row.id },
        });
        if (!connection || !current) return row;
        const updated = await lifecycle(tx, connection, current, context.now);
        return updated.status === 'PENDING'
          ? transition(
              tx,
              connection,
              updated,
              'DECLINED',
              declinedResult(),
              context.now,
              'client',
            )
          : updated;
      });
    }
    if (terminal(row))
      return collect(row, context, tool, hasState, context.now);
    if (responseAction === 'cancel')
      return toolErrorResult(
        toolError('cancelled', 'The confirmation was not completed.'),
      );
    if (row.status === 'CONFIRMED' || responseAction === 'accept')
      row = await poll(row, context.registry, waitLimit(input.waitMs));
    if (terminal(row)) return collect(row, context, tool, hasState, new Date());
    if (row.status === 'CONFIRMED') return timeoutResult(tool);
    return confirmationResponse(
      row,
      input.origin,
      input.productName,
      input.urlElicitation,
      responseAction === 'accept',
    );
  }

  async function project(
    row: ActionRecord,
    registry: readonly ToolDefinition[],
    now: Date,
  ): Promise<ExternalAgentPendingAction | null> {
    const loadedContext = await loadContext(
      row.agentConnectionId,
      registry,
      now,
      db,
    );
    const context = loadedContext === null ? null : { ...loadedContext };
    if (context !== null) delete context.db;
    // A removed grant is undiscoverable; paused grants still show waiting work.
    if (row.agentConnection.status === 'REVOKED') return null;
    const server =
      row.agentConnection.server === 'ACCOUNT' ? 'account' : 'tasks';
    const tool = findServerTool(registry, server, row.toolName);
    if (!tool || tool.confirmation === null) return null;
    let targets: { resourceKind: string; displayName: string }[] = [];
    if (context && row.arguments !== null && tool.prepare) {
      const parsed = tool.parseInput(row.arguments);
      if (parsed.ok) {
        const result = await tool.prepare(parsed.value, context);
        if (result.ok) targets = result.resolvedTargets;
      }
    }
    return {
      pendingActionId: row.externalId,
      connectionId: row.agentConnection.externalId,
      server,
      clientName: row.agentConnection.clientName,
      label: row.agentConnection.label,
      clientVerified: row.agentConnection.verified,
      toolName: row.toolName,
      confirmation: {
        class: tool.confirmation.class,
        action: resolvedAction(tool.confirmation, targets),
        effects: [...tool.confirmation.effects],
        resolvedTargets: targets,
      },
      status: STATUS[row.status],
      arguments: isRecord(row.arguments) ? row.arguments : null,
      requestedAt: row.createdAt.toISOString(),
      decisionExpiresAt: row.decisionExpiresAt.toISOString(),
      confirmedAt: row.confirmedAt?.toISOString() ?? null,
      terminalAt: row.terminalAt?.toISOString() ?? null,
      outcomeExpiresAt: row.outcomeExpiresAt?.toISOString() ?? null,
      outcome: storedResult(row.outcome),
    };
  }
  async function owned(input: BrowserRead): Promise<ActionRecord | null> {
    if (!isCanonicalUuid(input.pendingActionId)) return null;
    return db.agentPendingAction.findFirst({
      where: {
        externalId: input.pendingActionId,
        agentConnection: { userId: input.userId, status: { not: 'REVOKED' } },
      },
      include: ACTION_INCLUDE,
    });
  }
  async function readPendingActionForBrowser(
    input: BrowserRead,
  ): Promise<BrowserResult> {
    const initial = await owned(input);
    if (!initial) return { ok: false, error: 'not_found' };
    const now = input.now ?? new Date();
    const registry = input.registry ?? MCP_TOOL_REGISTRY;
    const row = await loadRow(initial.externalId, now);
    if (!row) return { ok: false, error: 'not_found' };
    await reconcile(row, registry, now);
    const current = await owned(input);
    if (!current) return { ok: false, error: 'not_found' };
    const value = await project(current, registry, now);
    return value ? { ok: true, value } : { ok: false, error: 'not_found' };
  }
  async function decidePendingActionForBrowser(
    input: BrowserDecision,
  ): Promise<BrowserResult> {
    const initial = await owned(input);
    if (!initial) return { ok: false, error: 'not_found' };
    const now = input.now ?? new Date();
    const registry = input.registry ?? MCP_TOOL_REGISTRY;
    // Prepare can read the host, which may outlast the transaction below.
    const precheck =
      input.decision === 'confirm' && initial.status === 'PENDING'
        ? await fresh(initial, registry, now)
        : null;
    const claim:
      | { ok: true; row: AgentPendingAction; run: boolean }
      | { ok: false; error: 'not_found' | 'expired' | 'conflict' } =
      await db.$transaction(async (tx) => {
        const connection = await lockAndLoadAgentConnection(
          tx,
          initial.agentConnectionId,
        );
        if (
          !connection ||
          connection.userId !== input.userId ||
          connection.status === 'REVOKED'
        )
          return { ok: false, error: 'not_found' };
        const row = await tx.agentPendingAction.findUnique({
          where: { id: initial.id },
        });
        if (!row) return { ok: false, error: 'not_found' };
        const current = await lifecycle(tx, connection, row, now);
        if (current.status === 'EXPIRED')
          return { ok: false, error: 'expired' };
        if (current.status !== 'PENDING')
          return { ok: false, error: 'conflict' };
        if (input.decision === 'decline')
          return {
            ok: true,
            row: await transition(
              tx,
              connection,
              current,
              'DECLINED',
              declinedResult(),
              now,
              'person',
              input,
            ),
            run: false,
          };
        const checked =
          precheck !== null && !precheck.ok
            ? precheck
            : await fresh(current, registry, now, tx, 'admission');
        if (!checked.ok)
          return {
            ok: true,
            row: await transition(
              tx,
              connection,
              current,
              'FAILED',
              checked.result,
              now,
              'person',
              input,
            ),
            run: false,
          };
        const updated = await tx.agentPendingAction.update({
          where: { id: current.id },
          data: {
            status: 'CONFIRMED',
            confirmedAt: now,
            decidingUserId: input.userId,
            decidingSessionId: input.sessionId,
          },
        });
        await audit(tx, connection, updated, 'person');
        return { ok: true, row: updated, run: true };
      });
    if (!claim.ok) return claim;
    if (claim.run) {
      // Durable claim survives a disconnected browser or an MCP caller timeout.
      void execute(claim.row, registry, now).catch(() => {
        log.error('Confirmed action completion unavailable', {
          pendingActionId: claim.row.externalId,
        });
      });
      await poll(claim.row, registry, waitLimit(input.waitMs), input.now);
    }
    return readPendingActionForBrowser({ ...input, registry });
  }
  async function listWaitingActions(input: {
    userId: number;
    connectionId?: number;
    registry?: readonly ToolDefinition[];
    now?: Date;
  }): Promise<ExternalAgentWaitingAction[]> {
    const now = input.now ?? new Date();
    const rows = await db.agentPendingAction.findMany({
      where: {
        agentConnectionId: input.connectionId,
        status: 'PENDING',
        decisionExpiresAt: { gt: now },
        agentConnection: { userId: input.userId, status: { not: 'REVOKED' } },
      },
      include: ACTION_INCLUDE,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const registry = input.registry ?? MCP_TOOL_REGISTRY;
    const actions: ExternalAgentWaitingAction[] = [];
    for (const row of rows) {
      const view = await project(row, registry, now);
      if (view)
        actions.push({
          pendingActionId: view.pendingActionId,
          connectionId: view.connectionId,
          clientName: view.clientName,
          label: view.label,
          server: view.server,
          action: view.confirmation.action,
          requestedAt: view.requestedAt,
          decisionExpiresAt: view.decisionExpiresAt,
        });
    }
    return actions;
  }
  async function countWaitingActions(input: {
    userId: number;
    now?: Date;
  }): Promise<number> {
    return db.agentPendingAction.count({
      where: {
        status: 'PENDING',
        decisionExpiresAt: { gt: input.now ?? new Date() },
        agentConnection: { userId: input.userId, status: { not: 'REVOKED' } },
      },
    });
  }
  async function expirePendingActionsDue(now = new Date()): Promise<number> {
    const due = await db.agentPendingAction.findMany({
      where: { status: 'PENDING', decisionExpiresAt: { lte: now } },
      select: { externalId: true },
    });
    let count = 0;
    for (const row of due) {
      const expired = await loadRow(row.externalId, now);
      if (expired?.status === 'EXPIRED') count++;
    }
    return count;
  }
  async function scrubPendingActionOutcomes(now = new Date()): Promise<number> {
    const rows = await db.agentPendingAction.findMany({
      where: {
        status: { in: ['EXECUTED', 'FAILED', 'DECLINED', 'EXPIRED'] },
        outcomeExpiresAt: { lte: now },
      },
      select: { externalId: true, arguments: true, outcome: true },
    });
    let count = 0;
    for (const row of rows) {
      await loadRow(row.externalId, now);
      if (row.arguments !== null || row.outcome !== null) count++;
    }
    // Bounded tombstones are not retained indefinitely. All connection-scoped
    // deletion follows the same lock order as admission and transitions.
    const tombstones = await db.agentPendingAction.findMany({
      where: {
        terminalAt: { lte: new Date(now.getTime() - TOMBSTONE_RETENTION_MS) },
        status: { in: ['EXECUTED', 'FAILED', 'DECLINED', 'EXPIRED'] },
      },
      select: { id: true, agentConnectionId: true },
    });
    for (const row of tombstones)
      await db.$transaction(async (tx) => {
        const connection = await lockAndLoadAgentConnection(
          tx,
          row.agentConnectionId,
        );
        if (connection)
          await tx.agentPendingAction.deleteMany({
            where: {
              id: row.id,
              terminalAt: {
                lte: new Date(now.getTime() - TOMBSTONE_RETENTION_MS),
              },
            },
          });
      });
    return count;
  }
  return {
    handleConfirmedToolCall,
    readPendingActionForBrowser,
    decidePendingActionForBrowser,
    listWaitingActions,
    countWaitingActions,
    expirePendingActionsDue,
    scrubPendingActionOutcomes,
  };
}

export async function handleConfirmedToolCall(
  input: ConfirmationCall,
): Promise<ConfirmationWireResult> {
  return createConfirmationService().handleConfirmedToolCall(input);
}
export async function readPendingActionForBrowser(
  input: BrowserRead,
): Promise<BrowserResult> {
  return createConfirmationService().readPendingActionForBrowser(input);
}
export async function decidePendingActionForBrowser(
  input: BrowserDecision,
): Promise<BrowserResult> {
  return createConfirmationService().decidePendingActionForBrowser(input);
}
export async function listWaitingActions(input: {
  userId: number;
  connectionId?: number;
  registry?: readonly ToolDefinition[];
  now?: Date;
}): Promise<ExternalAgentWaitingAction[]> {
  return createConfirmationService().listWaitingActions(input);
}
export async function countWaitingActions(input: {
  userId: number;
  now?: Date;
}): Promise<number> {
  return createConfirmationService().countWaitingActions(input);
}
export async function expirePendingActionsDue(
  now = new Date(),
): Promise<number> {
  return createConfirmationService().expirePendingActionsDue(now);
}
export async function scrubPendingActionOutcomes(
  now = new Date(),
): Promise<number> {
  return createConfirmationService().scrubPendingActionOutcomes(now);
}
