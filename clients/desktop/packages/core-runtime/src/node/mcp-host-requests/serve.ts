import {
  MCP_HOST_RESPONSE_MAX_BODY_BYTES,
  type McpHostRequest,
  type McpHostRequestRespondParams,
} from '@canopy/protocol/canopy-core';
import {
  reachBackFailureCause,
  reachBackFailureKind,
  type ReachBackReachability,
} from './reachability';
import type {
  ReachBackActivityEntry,
  ReachBackDecision,
  ReachBackServer,
} from './records';

export interface ReachBackUpstreamResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly configRevision?: string;
}

export interface ReachBackAdmission {
  readonly startsProcess: boolean;
  readonly configRevision: string;
}

export interface ReachBackForwarder {
  admit?(target: {
    readonly serverId: string;
    readonly configId: string;
  }): ReachBackAdmission | null;
  forward(
    server: ReachBackServer,
    request: {
      readonly method: 'POST' | 'DELETE';
      readonly headers: McpHostRequest['headers'];
      readonly body: Uint8Array;
      readonly signal: AbortSignal;
      readonly expectedConfigRevision?: string;
      readonly admission?: ReachBackAdmission;
    },
  ): Promise<ReachBackUpstreamResponse | 'configChanged'>;
}

export type ReachBackApprovalDecision = Extract<
  ReachBackDecision,
  'asked_allowed' | 'asked_denied' | 'approval_timeout' | 'no_window'
>;

export interface ReachBackApprovalRequest {
  readonly requestId: string;
  readonly chat: { readonly id: string; readonly title: string } | null;
  readonly serverName: string;
  readonly toolName: string | null;
  readonly arguments: unknown;
  readonly signal: AbortSignal;
}

export interface ReachBackServeDeps {
  readonly allowList: {
    find(
      accountId: string,
      target: {
        readonly connectionId: string;
        readonly serverId: string;
        readonly configId: string;
      },
    ): Promise<ReachBackServer | null>;
  };
  readonly log: {
    record(accountId: string, entry: ReachBackActivityEntry): Promise<void>;
  };
  readonly approver: {
    ask(request: ReachBackApprovalRequest): Promise<ReachBackApprovalDecision>;
  };
  readonly warn: (message: string, error?: unknown) => void;
  readonly forwarder: ReachBackForwarder;
  readonly reachability?: ReachBackReachability;
  readonly now?: () => Date;
}

type Answer = Omit<McpHostRequestRespondParams, 'requestId'>;

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

function json(status: number, value: unknown): Answer {
  return {
    status,
    headers: JSON_HEADERS,
    bodyBase64: Buffer.from(JSON.stringify(value)).toString('base64'),
  };
}

function rpcError(id: unknown, message: string): Answer {
  return json(200, {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32001, message },
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseBody(bodyBase64: string): unknown {
  if (bodyBase64 === '') return undefined;
  try {
    return JSON.parse(Buffer.from(bodyBase64, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

type ReadOnlyTools = Map<
  string,
  { readonly revision: string; readonly tools: ReadonlySet<string> }
>;

const MAX_TOOL_NAME_LENGTH = 256;

const serverKey = (server: ReachBackServer): string =>
  JSON.stringify([server.serverId, server.configId]);

const SETTINGS_CHANGED_NOT_STARTED =
  "This server's settings changed on that desktop, so it wasn't started. Try again.";

const REFUSALS: Partial<Record<ReachBackDecision, string>> = {
  tool_not_allowed: 'This tool is not allowed in cloud chats on that desktop.',
  asked_denied: 'The person at the desktop declined this tool call.',
  approval_timeout:
    'Nobody at the desktop answered in time, so the tool call was refused.',
  no_window:
    'The desktop could not ask about this tool call, so it was refused.',
};

export function createReachBackServer(deps: ReachBackServeDeps): {
  serve(
    accountId: string,
    request: McpHostRequest,
    signal: AbortSignal,
  ): Promise<McpHostRequestRespondParams>;
} {
  const now = deps.now ?? ((): Date => new Date());
  const readOnly: ReadOnlyTools = new Map();

  const record = (
    accountId: string,
    request: { serverId: string; configId: string },
    chat: { id: string; title: string } | null,
    toolName: string | null,
    decision: ReachBackDecision,
    status: number | null,
  ): void => {
    void deps.log
      .record(accountId, {
        at: now().toISOString(),
        chat,
        serverId: request.serverId,
        configId: request.configId,
        toolName,
        decision,
        status,
      })
      .catch((error: unknown) =>
        deps.warn('[cloud-reach-back] Could not record a call.', error),
      );
  };

  const forward = async (
    accountId: string,
    server: ReachBackServer,
    request: McpHostRequest,
    signal: AbortSignal,
    admission: ReachBackAdmission | undefined,
    expectedConfigRevision?: string,
  ): Promise<
    | {
        answer: Answer;
        body: Uint8Array | null;
        configRevision?: string;
      }
    | 'configChanged'
  > => {
    let response: ReachBackUpstreamResponse | 'configChanged';
    try {
      response = await deps.forwarder.forward(server, {
        method: request.method === 'DELETE' ? 'DELETE' : 'POST',
        headers: request.headers,
        body: Buffer.from(request.bodyBase64, 'base64'),
        signal,
        ...(expectedConfigRevision === undefined
          ? {}
          : { expectedConfigRevision }),
        ...(admission === undefined ? {} : { admission }),
      });
    } catch (error) {
      if (signal.aborted)
        return {
          answer: json(502, { error: 'mcp_server_unreachable' }),
          body: null,
        };
      const cause = reachBackFailureCause(error);
      deps.warn(
        `[cloud-reach-back] A desktop MCP server could not be reached: ${cause}`,
      );
      deps.reachability?.failed(
        accountId,
        server,
        cause,
        reachBackFailureKind(error),
      );
      return {
        answer: json(502, { error: 'mcp_server_unreachable' }),
        body: null,
      };
    }
    if (response === 'configChanged') return response;
    deps.reachability?.reached(accountId, server);
    if (response.body.byteLength > MCP_HOST_RESPONSE_MAX_BODY_BYTES)
      return {
        answer: json(502, { error: 'mcp_response_too_large' }),
        body: null,
      };
    const status =
      response.status >= 200 && response.status <= 599 ? response.status : 502;
    const headers: Answer['headers'] = {};
    for (const name of [
      'content-type',
      'mcp-session-id',
      'mcp-protocol-version',
    ] as const) {
      const value = response.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    return {
      answer: {
        status,
        headers,
        bodyBase64: Buffer.from(response.body).toString('base64'),
      },
      body: response.body,
      ...(response.configRevision === undefined
        ? {}
        : { configRevision: response.configRevision }),
    };
  };
  const forwardAnyway = async (
    accountId: string,
    server: ReachBackServer,
    request: McpHostRequest,
    signal: AbortSignal,
    admission: ReachBackAdmission | undefined,
  ): Promise<{
    answer: Answer;
    body: Uint8Array | null;
    configRevision?: string;
  }> => {
    const forwarded = await forward(
      accountId,
      server,
      request,
      signal,
      admission,
    );
    return forwarded === 'configChanged'
      ? { answer: json(409, { error: 'mcp_config_changed' }), body: null }
      : forwarded;
  };

  const filterToolList = (
    server: ReachBackServer,
    answer: Answer,
    body: Uint8Array,
    configRevision: string | undefined,
  ): Answer => {
    let message: unknown;
    try {
      message = JSON.parse(Buffer.from(body).toString('utf8'));
    } catch {
      return json(502, { error: 'mcp_response_unreadable' });
    }
    if (!isRecord(message) || !isRecord(message.result)) return answer;
    const tools = Array.isArray(message.result.tools)
      ? message.result.tools
      : [];
    const allowed = server.enabledTools ? new Set(server.enabledTools) : null;
    const kept = tools.filter(
      (tool): tool is Record<string, unknown> =>
        isRecord(tool) &&
        typeof tool.name === 'string' &&
        (allowed === null || allowed.has(tool.name)),
    );
    if (configRevision === undefined) readOnly.delete(serverKey(server));
    else
      readOnly.set(serverKey(server), {
        revision: configRevision,
        tools: new Set(
          kept
            .filter(
              (tool) =>
                isRecord(tool.annotations) &&
                tool.annotations.readOnlyHint === true,
            )
            .map((tool) => String(tool.name)),
        ),
      });
    return json(answer.status, {
      ...message,
      result: { ...message.result, tools: kept },
    });
  };

  return {
    async serve(accountId, request, signal) {
      let admitted: ReachBackAdmission | null | undefined;
      try {
        admitted = deps.forwarder.admit?.({
          serverId: request.serverId,
          configId: request.configId,
        });
      } catch {
        admitted = null;
      }
      const admission = admitted ?? undefined;
      const { chat } = request;
      const answer = (value: Answer): McpHostRequestRespondParams => ({
        requestId: request.requestId,
        ...value,
      });
      const server = await deps.allowList.find(accountId, request);
      if (server === null) {
        deps.warn(
          '[cloud-reach-back] Refused a request for a server not allowed here.',
        );
        record(accountId, request, chat, null, 'server_not_allowed', 404);
        return answer(json(404, { error: 'mcp_server_not_allowed' }));
      }
      if (request.method === 'GET')
        return answer(json(405, { error: 'method_not_allowed' }));
      if (request.method === 'DELETE')
        return answer(
          (await forwardAnyway(accountId, server, request, signal, admission))
            .answer,
        );

      const message = parseBody(request.bodyBase64);
      if (Array.isArray(message))
        return answer(json(400, { error: 'mcp_batch_not_supported' }));
      if (!isRecord(message) || typeof message.method !== 'string')
        return answer(json(400, { error: 'mcp_request_unreadable' }));
      const { method } = message;
      const checked: McpHostRequest = {
        ...request,
        headers: { ...request.headers, 'content-type': 'application/json' },
        bodyBase64: Buffer.from(JSON.stringify(message)).toString('base64'),
      };

      if (method === 'tools/list') {
        const {
          answer: forwarded,
          body,
          configRevision,
        } = await forwardAnyway(accountId, server, checked, signal, admission);
        return answer(
          body === null || forwarded.status !== 200
            ? forwarded
            : filterToolList(server, forwarded, body, configRevision),
        );
      }
      const { id } = message;
      if (method === 'initialize' && admitted === null)
        return answer(json(502, { error: 'mcp_server_unreachable' }));
      const forwardChecked = async (
        target: ReachBackServer,
        on: ReachBackAdmission,
      ): Promise<Answer> => {
        const forwarded = await forward(
          accountId,
          target,
          checked,
          signal,
          on,
          on.configRevision,
        );
        return forwarded === 'configChanged'
          ? rpcError(id, SETTINGS_CHANGED_NOT_STARTED)
          : forwarded.answer;
      };
      if (
        method === 'initialize' &&
        admission !== undefined &&
        !admission.startsProcess
      )
        return answer(await forwardChecked(server, admission));
      if (method === 'initialize' && admission?.startsProcess === true) {
        const started = await deps.approver.ask({
          requestId: request.requestId,
          chat,
          serverName: server.displayName,
          toolName: null,
          arguments: undefined,
          signal,
        });
        const refused = REFUSALS[started];
        if (refused !== undefined || signal.aborted) {
          record(accountId, request, chat, null, started, 200);
          return answer(rpcError(id, refused ?? 'The request was withdrawn.'));
        }
        const current = await deps.allowList.find(accountId, request);
        if (current === null) {
          record(accountId, request, chat, null, 'server_not_allowed', 404);
          return answer(json(404, { error: 'mcp_server_not_allowed' }));
        }
        const forwarded = await forwardChecked(current, admission);
        record(accountId, request, chat, null, started, forwarded.status);
        return answer(forwarded);
      }
      if (method !== 'tools/call')
        return answer(
          (await forwardAnyway(accountId, server, checked, signal, admission))
            .answer,
        );

      const params = isRecord(message.params) ? message.params : {};
      const toolName =
        typeof params.name === 'string' &&
        params.name.length > 0 &&
        params.name.length <= MAX_TOOL_NAME_LENGTH
          ? params.name
          : null;
      if (
        toolName === null ||
        (server.enabledTools !== null &&
          !server.enabledTools.includes(toolName))
      ) {
        record(accountId, request, chat, toolName, 'tool_not_allowed', 200);
        return answer(rpcError(id, REFUSALS.tool_not_allowed ?? ''));
      }
      const hinted = readOnly.get(serverKey(server));
      const decision: ReachBackDecision = server.allowWithoutAsking.includes(
        toolName,
      )
        ? 'allowed_without_asking'
        : hinted?.tools.has(toolName) === true
          ? 'read_only'
          : await deps.approver.ask({
              requestId: request.requestId,
              chat,
              serverName: server.displayName,
              toolName,
              arguments: params.arguments,
              signal,
            });
      const refusal = REFUSALS[decision];
      if (refusal !== undefined) {
        record(accountId, request, chat, toolName, decision, 200);
        return answer(rpcError(id, refusal));
      }
      if (signal.aborted) {
        record(accountId, request, chat, toolName, decision, null);
        return answer(rpcError(id, 'The request was withdrawn.'));
      }
      const current = await deps.allowList.find(accountId, request);
      if (
        current === null ||
        (current.enabledTools !== null &&
          !current.enabledTools.includes(toolName))
      ) {
        record(accountId, request, chat, toolName, 'tool_not_allowed', 200);
        return answer(rpcError(id, REFUSALS.tool_not_allowed ?? ''));
      }
      const forwarded = await forward(
        accountId,
        current,
        checked,
        signal,
        admission,
        decision === 'read_only' ? hinted?.revision : undefined,
      );
      if (forwarded === 'configChanged') {
        readOnly.delete(serverKey(server));
        record(accountId, request, chat, toolName, 'tool_not_allowed', 200);
        return answer(
          rpcError(
            id,
            "This server's settings changed on that desktop, so the call was not run. Try again.",
          ),
        );
      }
      record(
        accountId,
        request,
        chat,
        toolName,
        decision,
        forwarded.answer.status,
      );
      return answer(forwarded.answer);
    },
  };
}
