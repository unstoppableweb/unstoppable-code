import type {
  ExternalAgentComputersClient,
  ExternalAgentsClient,
  ExternalAgentsFailure,
  ExternalAgentsResult,
} from '@canopy/app-core';
import {
  EXTERNAL_AGENT_CONFIRMATION_CLASSES,
  EXTERNAL_AGENT_CONFIRMATION_MODES,
  EXTERNAL_AGENT_PENDING_ACTION_STATUSES,
  EXTERNAL_AGENT_SERVERS,
  EXTERNAL_AGENT_TOOL_GROUPS,
  externalAgentAccessSchema,
  externalAgentDesktopListSchema,
  externalAgentComputerListSchema,
  externalAgentComputerRemovalSchema,
  type ExternalAgentComputerConnectOutcome,
  type ExternalAgentAccessGroup,
  type ExternalAgentAccessSummary,
  type ExternalAgentAccessTool,
  type ExternalAgentActivityItem,
  type ExternalAgentActivityTarget,
  type ExternalAgentConnectionDetail,
  type ExternalAgentConnectionStatus,
  type ExternalAgentConnectionSummary,
  type ExternalAgentNotice,
  type ExternalAgentOrganization,
  type ExternalAgentPendingAction,
  type ExternalAgentPendingActionDecision,
  type ExternalAgentRevision,
  type ExternalAgentServerAddress,
  type ExternalAgentToolMarkers,
  type ExternalAgentToolResult,
  type ExternalAgentWaitingAction,
  type ExternalAgentsOverview,
  type ExternalAgentAccessUpdate,
} from '@canopy/protocol/external-agents';
import { HOSTED_FIRST_PARTY_CLIENTS } from '@canopy/protocol/remote-control';
import { z } from 'zod';
import { fetchBackendUrl } from '@/lib/backend-api/base';

type ExternalAgentsFetch = (
  path: string,
  init: RequestInit,
) => Promise<Response>;

const serverSchema = z.enum(EXTERNAL_AGENT_SERVERS);
const toolGroupSchema = z.enum(EXTERNAL_AGENT_TOOL_GROUPS);
const confirmationClassSchema = z.enum(EXTERNAL_AGENT_CONFIRMATION_CLASSES);
const confirmationModeSchema = z.enum(EXTERNAL_AGENT_CONFIRMATION_MODES);
const connectionStatusSchema: z.ZodType<ExternalAgentConnectionStatus> = z.enum(
  ['active', 'paused', 'expired'],
);
const externalAgentAccessSummarySchema: z.ZodType<ExternalAgentAccessSummary> =
  z.object({
    read: z.array(toolGroupSchema),
    write: z.array(toolGroupSchema),
    destructive: z.array(toolGroupSchema),
    organizations: z.union([
      z.literal('all'),
      z.number().int().nonnegative(),
      z.null(),
    ]),
    desktops: z.union([
      z.literal('all'),
      z.number().int().nonnegative(),
      z.null(),
    ]),
    managed: z.union([z.boolean(), z.null()]),
  });
const externalAgentConnectionSummaryFields = {
  id: z.string(),
  server: serverSchema,
  clientName: z.string(),
  label: z.string().nullable(),
  verified: z.boolean(),
  status: connectionStatusSchema,
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  access: externalAgentAccessSummarySchema,
  // A connection the product owns (Slack): the page shows its fixed access
  // and links to Settings → Connections instead of its own Pause and Remove.
  firstPartyClient: z.enum(HOSTED_FIRST_PARTY_CLIENTS).optional(),
};
const externalAgentConnectionSummarySchema: z.ZodType<ExternalAgentConnectionSummary> =
  z.object(externalAgentConnectionSummaryFields);
const externalAgentServerAddressSchema: z.ZodType<ExternalAgentServerAddress> =
  z.object({ server: serverSchema, url: z.string() });
const externalAgentNoticeSchema: z.ZodType<ExternalAgentNotice> = z.object({
  kind: z.enum(['connected', 'widened']),
  connectionId: z.string(),
  clientName: z.string(),
  label: z.string().nullable(),
  server: serverSchema,
  at: z.string(),
});
const externalAgentWaitingActionSchema: z.ZodType<ExternalAgentWaitingAction> =
  z.object({
    pendingActionId: z.string(),
    connectionId: z.string(),
    clientName: z.string(),
    label: z.string().nullable(),
    server: serverSchema,
    action: z.string(),
    requestedAt: z.string(),
    decisionExpiresAt: z.string(),
  });
const externalAgentsOverviewSchema: z.ZodType<ExternalAgentsOverview> =
  z.object({
    notices: z.array(externalAgentNoticeSchema),
    waiting: z.array(externalAgentWaitingActionSchema),
    servers: z.array(externalAgentServerAddressSchema),
    cursorClientId: z.string(),
    connections: z.array(externalAgentConnectionSummarySchema),
  });

const externalAgentToolMarkersSchema: z.ZodType<ExternalAgentToolMarkers> =
  z.object({
    spendsCredits: z.boolean(),
    sendsEmail: z.boolean(),
    publicEffect: z.boolean(),
    actsOnRemote: z.boolean(),
  });
const externalAgentAccessToolSchema: z.ZodType<ExternalAgentAccessTool> =
  z.object({
    name: z.string(),
    title: z.string(),
    access: z.enum(['read', 'write']),
    defaultOff: z.boolean(),
    markers: externalAgentToolMarkersSchema,
    hosts: z
      .object({ managed: z.boolean(), connected: z.boolean() })
      .nullable(),
  });
const externalAgentAccessGroupSchema: z.ZodType<ExternalAgentAccessGroup> =
  z.object({
    id: toolGroupSchema,
    label: z.string(),
    description: z.string(),
    writable: z.boolean(),
    destructive: z.boolean(),
    destructiveTools: z.array(z.string().min(1)),
    writeUnavailableReason: z.string().nullable(),
    minimum: z.enum(['off', 'read']),
    unavailableReason: z.string().nullable(),
    tools: z.array(externalAgentAccessToolSchema),
  });
const externalAgentOrganizationSchema: z.ZodType<ExternalAgentOrganization> =
  z.object({
    id: z.string(),
    name: z.string(),
    roleLine: z.string(),
    personal: z.boolean(),
    unavailableReason: z.string().nullable(),
  });
const externalAgentActivityTargetSchema: z.ZodType<ExternalAgentActivityTarget> =
  z.object({
    kind: z.enum(['organization', 'project', 'remote', 'task']),
    id: z.string(),
    label: z.string().nullable(),
  });
const externalAgentActivityItemSchema: z.ZodType<ExternalAgentActivityItem> =
  z.object({
    at: z.string(),
    tool: z.string(),
    toolTitle: z.string().nullable(),
    targets: z.array(externalAgentActivityTargetSchema),
    outcome: z.enum(['success', 'error']),
    outcomeCode: z.string().nullable(),
  });
const externalAgentConnectionDetailSchema: z.ZodType<ExternalAgentConnectionDetail> =
  z.object({
    ...externalAgentConnectionSummaryFields,
    revision: z.number().int().min(1),
    from: z.string().nullable(),
    returnsTo: z.string(),
    loopback: z.boolean(),
    groups: z.array(externalAgentAccessGroupSchema),
    current: externalAgentAccessSchema,
    organizations: z.array(externalAgentOrganizationSchema),
    remoteControlEnabled: z.boolean(),
    maxTools: z.number().int().nonnegative(),
    activity: z.array(externalAgentActivityItemSchema),
    confirmationClasses: z.array(confirmationClassSchema),
    confirmation: z.object({
      profile: confirmationModeSchema,
      settings: confirmationModeSchema,
      membership: confirmationModeSchema,
      sharing: confirmationModeSchema,
      content: confirmationModeSchema,
      task: confirmationModeSchema,
      pipeline: confirmationModeSchema,
    }),
    waiting: z.array(externalAgentWaitingActionSchema),
    textContentCompatibility: z.boolean(),
  });

const externalAgentToolResultSchema: z.ZodType<ExternalAgentToolResult> =
  z.object({
    resultType: z.literal('complete'),
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    structuredContent: z.record(z.string(), z.unknown()),
    isError: z.boolean(),
  });
const externalAgentPendingActionSchema: z.ZodType<ExternalAgentPendingAction> =
  z.object({
    pendingActionId: z.string(),
    connectionId: z.string(),
    server: serverSchema,
    clientName: z.string(),
    label: z.string().nullable(),
    clientVerified: z.boolean(),
    toolName: z.string(),
    confirmation: z.object({
      class: z.union([confirmationClassSchema, z.literal('destructive')]),
      action: z.string(),
      effects: z.array(z.string()),
      resolvedTargets: z.array(
        z.object({ resourceKind: z.string(), displayName: z.string() }),
      ),
    }),
    status: z.enum(EXTERNAL_AGENT_PENDING_ACTION_STATUSES),
    arguments: z.record(z.string(), z.unknown()).nullable(),
    requestedAt: z.string(),
    decisionExpiresAt: z.string(),
    confirmedAt: z.string().nullable(),
    terminalAt: z.string().nullable(),
    outcomeExpiresAt: z.string().nullable(),
    outcome: externalAgentToolResultSchema.nullable(),
  });
const waitingCountSchema = z.object({ count: z.number().int().nonnegative() });

function requestInit(method: string, body?: unknown): RequestInit {
  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  return {
    method,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    cache: 'no-store',
    ...(serializedBody === undefined ? {} : { body: serializedBody }),
  };
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function responseErrorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) {
    return undefined;
  }
  return typeof body.error === 'string' ? body.error : undefined;
}

async function failureForResponse(
  response: Response,
): Promise<ExternalAgentsFailure> {
  if (response.status === 404) return 'not_found';
  if (response.status === 409) {
    const error = responseErrorCode(await readBody(response));
    return error === 'expired' ? 'expired' : 'conflict';
  }
  if (response.status === 422) return 'invalid_policy';
  return 'unavailable';
}

function isSuccess(response: Response): boolean {
  return response.status >= 200 && response.status < 300;
}

// Paths are after the backend base (`/api` by default): `fetchBackendUrl`
// adds the base, so these routes are `/api/v1/external-agents/...`.
function connectionPath(connectionId: string): string {
  return `/v1/external-agents/connections/${encodeURIComponent(connectionId)}`;
}

function pendingActionPath(pendingActionId: string): string {
  return `/v1/external-agents/pending-actions/${encodeURIComponent(pendingActionId)}`;
}

// Hosted agents and computers (CAN-5985).
const COMPUTERS_PATH = '/v1/external-agents/computers';
const PAIR_PATH = '/v1/mcp/remotes/pair';

type ConnectFailureStatus = Exclude<
  ExternalAgentComputerConnectOutcome,
  { status: 'paired' }
>['status'];

const pairEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('code'), code: z.string().regex(/^\d{6}$/) }),
  z.object({ type: z.literal('paired'), remoteId: z.uuid() }),
  z.object({ type: z.literal('failed'), reason: z.string() }),
]);

function pairFailureStatus(reason: string): ConnectFailureStatus {
  switch (reason) {
    case 'denied':
    case 'offline':
    case 'host_unsupported':
    case 'timeout':
    case 'cancelled':
      return reason;
    default:
      return 'failed';
  }
}

function pairRefusalStatus(code: string | undefined): ConnectFailureStatus {
  switch (code) {
    case 'hosted_pairing_busy':
      return 'busy';
    case 'hosted_capacity':
      return 'capacity';
    case 'entitlement_denied':
      return 'plan_required';
    default:
      return 'failed';
  }
}

/** Reads `event:`/`data:` frames until one result arrives or the stream ends. */
async function readPairStream(
  body: ReadableStream<Uint8Array>,
  onCode: (code: string) => void,
): Promise<ExternalAgentComputerConnectOutcome> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { status: 'failed' };
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n');
        if (!data) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(data);
        } catch {
          continue;
        }
        const event = pairEventSchema.safeParse(raw);
        if (!event.success) continue;
        if (event.data.type === 'code') onCode(event.data.code);
        else if (event.data.type === 'paired')
          return { status: 'paired', remoteId: event.data.remoteId };
        else return { status: pairFailureStatus(event.data.reason) };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function createHttpExternalAgentComputersClient(
  fetchImpl: ExternalAgentsFetch,
): ExternalAgentComputersClient {
  const fetchResponse = async (
    path: string,
    init: RequestInit,
  ): Promise<Response | null> => {
    try {
      return await fetchImpl(path, init);
    } catch {
      return null;
    }
  };
  return {
    list: async () => {
      const response = await fetchResponse(COMPUTERS_PATH, requestInit('GET'));
      if (response === null) return { ok: false, error: 'unavailable' };
      if (!isSuccess(response))
        return { ok: false, error: await failureForResponse(response) };
      const parsed = externalAgentComputerListSchema.safeParse(
        await readBody(response),
      );
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: 'unavailable' };
    },
    connect: async (deviceId, onCode, signal) => {
      let response: Response | null;
      try {
        response = await fetchImpl(PAIR_PATH, {
          ...requestInit('POST', { deviceId }),
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          signal,
        });
      } catch {
        return signal.aborted
          ? { ok: true, value: { status: 'cancelled' } }
          : { ok: false, error: 'unavailable' };
      }
      if (!isSuccess(response)) {
        if (response.status === 404) return { ok: false, error: 'not_found' };
        const code = responseErrorCode(await readBody(response));
        return { ok: true, value: { status: pairRefusalStatus(code) } };
      }
      if (!response.body) return { ok: false, error: 'unavailable' };
      try {
        return { ok: true, value: await readPairStream(response.body, onCode) };
      } catch {
        return signal.aborted
          ? { ok: true, value: { status: 'cancelled' } }
          : { ok: false, error: 'unavailable' };
      }
    },
    remove: async (remoteId) => {
      const response = await fetchResponse(
        `${COMPUTERS_PATH}/${encodeURIComponent(remoteId)}/remove`,
        requestInit('POST'),
      );
      if (response === null) return { ok: false, error: 'unavailable' };
      if (!isSuccess(response))
        return { ok: false, error: await failureForResponse(response) };
      const parsed = externalAgentComputerRemovalSchema.safeParse(
        await readBody(response),
      );
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: 'unavailable' };
    },
  };
}

export function createHttpExternalAgentsClient(options?: {
  readonly fetchImpl?: ExternalAgentsFetch;
  /** Adds the Computers surface; the server gates every request again. */
  readonly computersEnabled?: boolean;
}): ExternalAgentsClient {
  const fetchImpl =
    options?.fetchImpl ?? ((path, init) => fetchBackendUrl(path, init));

  const fetchResponse = async (
    path: string,
    init: RequestInit,
  ): Promise<Response | null> => {
    try {
      return await fetchImpl(path, init);
    } catch {
      return null;
    }
  };

  const getConnection = async (
    connectionId: string,
  ): Promise<ExternalAgentsResult<ExternalAgentConnectionDetail>> => {
    const response = await fetchResponse(
      connectionPath(connectionId),
      requestInit('GET'),
    );
    if (response === null) return { ok: false, error: 'unavailable' };
    if (!isSuccess(response)) {
      return { ok: false, error: await failureForResponse(response) };
    }

    const parsed = externalAgentConnectionDetailSchema.safeParse(
      await readBody(response),
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, error: 'unavailable' };
  };

  const actionWithDetail = async (
    connectionId: string,
    path: string,
    init: RequestInit,
  ): Promise<ExternalAgentsResult<ExternalAgentConnectionDetail>> => {
    const response = await fetchResponse(path, init);
    if (response === null) return { ok: false, error: 'unavailable' };
    if (!isSuccess(response)) {
      return { ok: false, error: await failureForResponse(response) };
    }

    const parsed = externalAgentConnectionDetailSchema.safeParse(
      await readBody(response),
    );
    if (parsed.success) return { ok: true, value: parsed.data };
    return getConnection(connectionId);
  };

  const readPendingAction = async (
    path: string,
    init: RequestInit,
  ): Promise<ExternalAgentsResult<ExternalAgentPendingAction>> => {
    const response = await fetchResponse(path, init);
    if (response === null) return { ok: false, error: 'unavailable' };
    if (!isSuccess(response)) {
      return { ok: false, error: await failureForResponse(response) };
    }

    const parsed = externalAgentPendingActionSchema.safeParse(
      await readBody(response),
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, error: 'unavailable' };
  };

  return {
    getOverview: async () => {
      const response = await fetchResponse(
        '/v1/external-agents',
        requestInit('GET'),
      );
      if (response === null) return { ok: false, error: 'unavailable' };
      if (!isSuccess(response)) {
        return { ok: false, error: await failureForResponse(response) };
      }

      const parsed = externalAgentsOverviewSchema.safeParse(
        await readBody(response),
      );
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: 'unavailable' };
    },
    getConnection,
    updateAccess: (connectionId, update: ExternalAgentAccessUpdate) =>
      actionWithDetail(
        connectionId,
        `${connectionPath(connectionId)}/access`,
        requestInit('PUT', update),
      ),
    pause: (connectionId, revision) => {
      const body: ExternalAgentRevision = { revision };
      return actionWithDetail(
        connectionId,
        `${connectionPath(connectionId)}/pause`,
        requestInit('POST', body),
      );
    },
    resume: (connectionId, revision) => {
      const body: ExternalAgentRevision = { revision };
      return actionWithDetail(
        connectionId,
        `${connectionPath(connectionId)}/resume`,
        requestInit('POST', body),
      );
    },
    remove: async (connectionId) => {
      const response = await fetchResponse(
        connectionPath(connectionId),
        requestInit('DELETE'),
      );
      if (response === null) return { ok: false, error: 'unavailable' };
      if (!isSuccess(response)) {
        return { ok: false, error: await failureForResponse(response) };
      }
      return { ok: true, value: null };
    },
    getPendingAction: (pendingActionId) =>
      readPendingAction(pendingActionPath(pendingActionId), requestInit('GET')),
    decidePendingAction: (pendingActionId, decision) => {
      const body: ExternalAgentPendingActionDecision = {
        pendingActionId,
        decision,
      };
      return readPendingAction(
        `${pendingActionPath(pendingActionId)}/decision`,
        requestInit('POST', body),
      );
    },
    getWaitingCount: async () => {
      const response = await fetchResponse(
        '/v1/external-agents/waiting-count',
        requestInit('GET'),
      );
      if (response === null) return { ok: false, error: 'unavailable' };
      if (!isSuccess(response)) {
        return { ok: false, error: await failureForResponse(response) };
      }

      const parsed = waitingCountSchema.safeParse(await readBody(response));
      return parsed.success
        ? { ok: true, value: parsed.data.count }
        : { ok: false, error: 'unavailable' };
    },
    listDesktops: async () => {
      const response = await fetchResponse(
        '/v1/external-agents/desktops',
        requestInit('GET'),
      );
      if (response === null) return { ok: false, error: 'unavailable' };
      if (!isSuccess(response)) {
        return { ok: false, error: await failureForResponse(response) };
      }

      const parsed = externalAgentDesktopListSchema.safeParse(
        await readBody(response),
      );
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: 'unavailable' };
    },
    ...(options?.computersEnabled === true
      ? { computers: createHttpExternalAgentComputersClient(fetchImpl) }
      : {}),
  };
}
