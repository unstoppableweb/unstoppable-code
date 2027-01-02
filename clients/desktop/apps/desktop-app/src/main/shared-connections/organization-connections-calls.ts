import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS as WRITES,
  type CanopyErrorKind,
  type SharedConnectionUsageListParams,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import { runOnDaemon } from '../lib/daemon-integration-credential-seam-route';

const CALL_TIMEOUT_MS = 30_000;

type InstructionName = keyof typeof WRITES;

export interface OrganizationConnectionsCalls {
  list(organizationId: string): Promise<unknown>;
  tools(
    organizationId: string,
    connectionId: string,
    projectId?: string,
  ): Promise<unknown>;
  usage(params: SharedConnectionUsageListParams): Promise<unknown>;
  instruction(name: InstructionName, params: unknown): Promise<unknown>;
}

function refused(kind: CanopyErrorKind, message: string): CanopyClientError {
  return new CanopyClientError({ kind, message, retry: { kind: 'never' } });
}

function valid<T>(
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  },
  params: unknown,
): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw refused('invalid_argument', 'Invalid request.');
  return parsed.data;
}

type Bound = { readonly metadata: object; readonly signal: AbortSignal };
type Send = (client: ElectronDaemonClient, options: Bound) => Promise<unknown>;

async function withClient(
  keyed: boolean,
  meta: object | undefined,
  send: Send,
): Promise<unknown> {
  const expectedCloudAccountId = (await loadCanopyCloudAccount())?.account?.id;
  if (!expectedCloudAccountId)
    throw refused('unauthenticated', 'Not signed in.');
  const deadlineAt = new Date(Date.now() + CALL_TIMEOUT_MS).toISOString();
  const metadata = { ...meta, expectedCloudAccountId, deadlineAt };
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  try {
    return await runOnDaemon(keyed, (client) =>
      send(client, { metadata, signal }),
    );
  } catch (error) {
    throw error instanceof CanopyOperationError
      ? new CanopyClientError(error.payload)
      : refused('unavailable', 'Daemon unavailable.');
  }
}

const CONNECT = 'core.integration.sharedConnection.connect';
const RECONNECT = 'core.integration.sharedConnection.reconnect';
const DISCONNECT = 'core.integration.sharedConnection.disconnect';
const REMOVE = 'core.integration.sharedConnection.remove';
const PROJECTS = 'core.integration.sharedConnection.projects.update';
const INSTRUCTIONS: Readonly<
  Record<InstructionName, (params: unknown) => Promise<unknown>>
> = {
  [CONNECT]: (params) => {
    const data = valid(WRITES[CONNECT].params, params);
    return withClient(true, data._meta, (c, o) =>
      c.instruction(CONNECT, data, o),
    );
  },
  [RECONNECT]: (params) => {
    const data = valid(WRITES[RECONNECT].params, params);
    return withClient(true, data._meta, (c, o) =>
      c.instruction(RECONNECT, data, o),
    );
  },
  [DISCONNECT]: (params) => {
    const data = valid(WRITES[DISCONNECT].params, params);
    return withClient(true, data._meta, (c, o) =>
      c.instruction(DISCONNECT, data, o),
    );
  },
  [REMOVE]: (params) => {
    const data = valid(WRITES[REMOVE].params, params);
    return withClient(true, data._meta, (c, o) =>
      c.instruction(REMOVE, data, o),
    );
  },
  [PROJECTS]: (params) => {
    const data = valid(WRITES[PROJECTS].params, params);
    return withClient(true, data._meta, (c, o) =>
      c.instruction(PROJECTS, data, o),
    );
  },
};

export function createWebCoreOrganizationConnectionsCalls(): OrganizationConnectionsCalls {
  return {
    list: (organizationId) =>
      withClient(false, undefined, (client, options) =>
        client.query(
          'core.integration.sharedConnection.list',
          { organizationId },
          options,
        ),
      ),
    usage: (params) =>
      withClient(false, undefined, (client, options) =>
        client.query(
          'core.integration.sharedConnection.usage.list',
          params,
          options,
        ),
      ),
    tools: (organizationId, connectionId, projectId) =>
      withClient(false, undefined, (client, options) =>
        client.query(
          'core.integration.sharedConnection.tools',
          {
            organizationId,
            connectionId,
            ...(projectId === undefined ? {} : { projectId }),
          },
          options,
        ),
      ),
    instruction: async (name, params) => await INSTRUCTIONS[name](params),
  };
}
