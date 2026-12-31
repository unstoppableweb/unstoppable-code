import { createHash } from 'node:crypto';
import { app } from 'electron';
import {
  CanopyClientError,
  createCanopyClient,
  type CanopyClient,
} from '@canopy/core-client';
import {
  CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  SharedConnectionSessionIssueResultSchema,
  composeCanopyInstructionRegistries,
  composeCanopyQueryRegistries,
  type SharedConnectionSessionIssueResult,
} from '@canopy/protocol/canopy-core';
import { resolveCanopyCloudCredentialContext } from '../canopy-cloud/client';
import { connectWebCore } from '../canopy-cloud/web-core-connection';
import { desktopWebCoreBindingOptions } from '../ipc/cloud-chats';

export type SharedConnectionSessionRead =
  | { readonly kind: 'ok'; readonly value: SharedConnectionSessionIssueResult }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'refused'; readonly message: string };

export interface ScheduledClaimRequest {
  readonly writes?: Readonly<Record<string, readonly string[]>>;
}

export interface SharedConnectionCalls {
  issue(
    projectId: string,
    chatId: string,
    scheduled?: ScheduledClaimRequest,
  ): Promise<SharedConnectionSessionRead>;
}

const OPERATION = 'core.integration.sharedConnection.session.issue';
const CALL_TIMEOUT_MS = 30_000;
const REFUSALS = new Set([
  'not_found',
  'permission_denied',
  'failed_precondition',
]);

const DEFINITIONS = {
  queries: composeCanopyQueryRegistries(CORE_TRANSPORT_QUERY_DEFINITIONS),
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS,
  ),
  streams: {},
};

type Client = CanopyClient<
  (typeof DEFINITIONS)['queries'],
  (typeof DEFINITIONS)['instructions']
>;

export function createWebCoreSharedConnectionCalls(): SharedConnectionCalls {
  return {
    async issue(projectId, chatId, scheduled) {
      const binding = {
        ...desktopWebCoreBindingOptions(),
        isEnabled: (): boolean => true,
      };
      const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
      try {
        const client: Client = await createCanopyClient({
          connection: await connectWebCore(binding, signal),
          clientName: 'canopy-desktop-shared-connections',
          clientVersion: app.getVersion(),
          definitions: DEFINITIONS,
          signal,
        });
        try {
          if (!client.manifest.has('operations', OPERATION))
            return { kind: 'unavailable' };
          return {
            kind: 'ok',
            value: SharedConnectionSessionIssueResultSchema.parse(
              await client.instruction(OPERATION, {
                projectId,
                chatId,
                ...(scheduled === undefined
                  ? {}
                  : {
                      run: 'scheduled' as const,
                      ...(scheduled.writes === undefined
                        ? {}
                        : {
                            writes: Object.fromEntries(
                              Object.entries(scheduled.writes).map(
                                ([id, tools]) => [id, [...tools]],
                              ),
                            ),
                          }),
                    }),
              }),
            ),
          };
        } finally {
          await client.close();
        }
      } catch (error) {
        if (
          error instanceof CanopyClientError &&
          REFUSALS.has(error.payload.kind)
        )
          return { kind: 'refused', message: error.payload.message };
        if (
          scheduled !== undefined &&
          error instanceof CanopyClientError &&
          error.payload.kind === 'invalid_argument'
        )
          return { kind: 'unavailable' };
        throw error;
      }
    },
  };
}

const REUSE_MS = 5 * 60_000;
const EXPIRY_MARGIN_MS = 60 * 60_000;

export interface SharedConnectionSessions {
  forChat(
    projectId: string,
    chatId: string,
    options?: {
      readonly fresh?: boolean;
      readonly scheduled?: ScheduledClaimRequest;
    },
  ): Promise<SharedConnectionSessionRead>;
}

export function createSharedConnectionSessions(deps: {
  calls: SharedConnectionCalls;
  owner: () => Promise<string>;
  now?: () => number;
}): SharedConnectionSessions {
  const now = deps.now ?? Date.now;
  const kept = new Map<
    string,
    { readonly until: number; readonly read: SharedConnectionSessionRead }
  >();
  const inFlight = new Map<string, Promise<SharedConnectionSessionRead>>();
  return {
    async forChat(projectId, chatId, options) {
      const scheduled = options?.scheduled;
      const run =
        scheduled === undefined
          ? 'attended'
          : Object.keys(scheduled.writes ?? {})
              .sort()
              .map((id) => [id, [...(scheduled.writes?.[id] ?? [])].sort()]);
      const key = JSON.stringify([await deps.owner(), projectId, chatId, run]);
      const cached = kept.get(key);
      if (options?.fresh !== true && cached && cached.until > now())
        return cached.read;
      const running = inFlight.get(key);
      if (running) return running;
      const pending = deps.calls
        .issue(projectId, chatId, scheduled)
        .then((read) => {
          if (read.kind === 'ok') {
            const expires = Date.parse(read.value.expiresAt);
            const until = Math.min(
              now() + REUSE_MS,
              Number.isFinite(expires) ? expires - EXPIRY_MARGIN_MS : 0,
            );
            if (until > now()) kept.set(key, { until, read });
          } else kept.delete(key);
          return read;
        })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
      return pending;
    },
  };
}

let production: SharedConnectionSessions | null = null;

export function sharedConnectionSessions(): SharedConnectionSessions {
  production ??= createSharedConnectionSessions({
    calls: createWebCoreSharedConnectionCalls(),
    owner: async () => {
      const credentials = await resolveCanopyCloudCredentialContext();
      return createHash('sha256')
        .update(JSON.stringify([credentials.baseUrl, credentials.apiKey]))
        .digest('hex');
    },
  });
  return production;
}
