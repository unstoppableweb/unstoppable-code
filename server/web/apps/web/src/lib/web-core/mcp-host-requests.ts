// Reach-back for desktop-key connections (CAN-6176): the owning desktop
// receives its cloud chats' MCP requests and answers them. Only a connection
// opened with a desktop key holds `core.integration.host` (manifest.ts), so a
// browser session is refused before these handlers run.

import 'server-only';
import {
  CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MCP_HOST_STREAM_DEFINITIONS,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isDesktopCloudChatsEnabledFor } from '@/lib/feature-flags/desktop-cloud-chats';
import { isMcpAccountConnectionsEnabledFor } from '@/lib/feature-flags/mcp-account-connections';
import {
  MCP_HOST_REQUESTS_METHOD,
  desktopHostStream,
  reportDesktopServing,
  respondToDesktopHostRequest,
} from '@/lib/mcp-connections/host-requests';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  defineWebCoreStream,
  refuse,
  type WebCoreDomainOperation,
  type WebCoreStreamFrame,
} from '@/lib/web-core/operations';

const STREAM =
  CORE_INTEGRATION_MCP_HOST_STREAM_DEFINITIONS[MCP_HOST_REQUESTS_METHOD];
const RESPOND =
  CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS[
    'core.integration.mcpHostRequest.respond'
  ];

const REPORT =
  CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS[
    'core.integration.mcpHostStatus.report'
  ];

const CURSOR_EPOCH = 'mcp-host-requests-v1';
const MAX_IN_FLIGHT = 8;

const at = (sequence: number): CanopyStreamCursor => ({
  daemonEpoch: CURSOR_EPOCH,
  sequence,
});

function hostKeyOf(session: WebCoreSession): number {
  if (session.auth.kind !== 'desktop-key')
    throw refuse('permission_denied', 'Only a desktop serves its servers.');
  return session.auth.userApiKeyId;
}

/** Both reach-back gates, for the caller's own targeting context. */
async function reachBackEnabled(session: WebCoreSession): Promise<boolean> {
  if (session.auth.kind !== 'desktop-key') return false;
  const context = await buildBrowserUserFeatureFlagContext(session.user);
  return (
    (await isMcpAccountConnectionsEnabledFor(context)) &&
    (await isDesktopCloudChatsEnabledFor(context))
  );
}

async function* frames(context: {
  readonly session: WebCoreSession;
  readonly from: CanopyStreamCursor;
  readonly signal: AbortSignal;
}): AsyncGenerator<WebCoreStreamFrame> {
  // Stays open while idle, woken by the proxy's next request or withdrawal.
  // Each request is claimed in `ready`, after any wait for room; one settled
  // first is sent as its withdrawal.
  const stream = desktopHostStream(
    hostKeyOf(context.session),
    context.from.sequence,
    context.signal,
    () => reachBackEnabled(context.session),
  );
  // Closing these frames closes the inner stream too, which releases its
  // watcher; an early close (abort, a lost delivery, a retry) is common.
  try {
    for (;;) {
      const next = await stream.next();
      if (next.done) {
        if (next.value === 'disabled')
          yield {
            kind: 'end',
            outcome: 'error',
            error: {
              kind: 'capability_unavailable',
              message: 'Desktop MCP servers are not available in cloud chats.',
              retry: { kind: 'never' },
            },
          };
        return;
      }
      const frame = next.value;
      yield {
        kind: 'item',
        cursor: at(frame.sequence),
        itemId: frame.itemId,
        occurredAt: frame.occurredAt.toISOString(),
        // Read when the pump sends it, after `ready` ran.
        get item(): unknown {
          return frame.item;
        },
        ...(frame.ready === undefined ? {} : { ready: frame.ready }),
      };
    }
  } finally {
    await stream.return('closed');
  }
}

export const WEB_CORE_MCP_HOST_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  [MCP_HOST_REQUESTS_METHOD]: defineWebCoreStream(
    MCP_HOST_REQUESTS_METHOD,
    STREAM,
    ({ session }) => {
      hostKeyOf(session);
      return Promise.resolve({
        from: at(0),
        acceptedCursor: null,
        maxInFlight: MAX_IN_FLIGHT,
      });
    },
    (context) => frames(context),
    reachBackEnabled,
  ),
  'core.integration.mcpHostRequest.respond': defineWebCoreOperation(
    'core.integration.mcpHostRequest.respond',
    RESPOND,
    async ({ session, params }) => {
      const result = await respondToDesktopHostRequest(
        hostKeyOf(session),
        params,
      );
      if (result === null)
        throw refuse('not_found', 'No request of this desktop has that id.', {
          code: 'core.integration.mcpHostRequestNotFound',
          retry: { kind: 'never' },
        });
      return result;
    },
    reachBackEnabled,
  ),
  // Only the key that serves a connection writes its serving state
  // (CAN-6659), over the connection the state is then tied to.
  'core.integration.mcpHostStatus.report': defineWebCoreOperation(
    'core.integration.mcpHostStatus.report',
    REPORT,
    async ({ session, params }) => {
      const hostApiKeyId = hostKeyOf(session);
      const connectionRowId =
        session.auth.kind === 'desktop-key'
          ? session.auth.connectionRowId
          : undefined;
      if (connectionRowId === undefined)
        throw refuse(
          'permission_denied',
          'A desktop reports over its own connection.',
        );
      const result = await reportDesktopServing({
        hostApiKeyId,
        connectionRowId,
        servers: params.servers,
        now: new Date(),
      });
      if (result === 'not_owned')
        throw refuse(
          'permission_denied',
          'This desktop does not serve every server in the report.',
          {
            code: 'core.integration.mcpHostConnectionNotOwned',
            retry: { kind: 'never' },
          },
        );
      return {
        reportedAt: result.reportedAt.toISOString(),
        servers: result.servers,
      };
    },
    reachBackEnabled,
  ),
};
