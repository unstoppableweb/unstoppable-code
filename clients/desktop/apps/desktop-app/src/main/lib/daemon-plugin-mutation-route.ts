import { withCodexInstallRoute } from '../plugins/codex-install-route';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CATALOG_PLUGIN_WRITE_GRANTS,
  PLUGIN_MUTATION_HOLD_MS,
  PLUGIN_MUTATION_TICKET_LOST,
  PLUGIN_MUTATION_WAIT_MS,
  type PluginMutationRequest,
  type PluginMutationResult,
} from '@canopy/protocol/canopy-core';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_PLUGIN_MUTATION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const lifetime = new AbortController();
const CALL_MS = 10_000;

function unreachable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.plugin.mutation.daemonUnreachable',
    message: "Couldn't reach the background service. Try again.",
    retry: { kind: 'after_refresh', resource: 'core.catalog.plugin.mutation' },
  });
}

type Send = (params: PluginMutationRequest) => Promise<PluginMutationResult>;

/** Hold a single ticket on one session, including for multi-minute installs. */
export async function withPluginMutationTicket<T>(
  send: Send,
  operation: (confirm: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const ticket = randomUUID();
  const request = async (
    action: 'acquire' | 'renew' | 'release',
  ): Promise<PluginMutationResult> => {
    const budget =
      CALL_MS + (action === 'acquire' ? PLUGIN_MUTATION_WAIT_MS : 0);
    try {
      return await send({
        action,
        ticket,
        ...(action === 'acquire' && { codexHost: true as const }),
        _meta: { deadlineAt: new Date(Date.now() + budget).toISOString() },
      });
    } catch (error) {
      if (
        error instanceof CanopyClientError ||
        error instanceof CanopyOperationError
      ) {
        const { payload } = error;
        if (payload.code !== undefined || payload.kind !== 'unavailable')
          throw error;
      }
      throw unreachable();
    }
  };
  const settlements: Promise<PluginMutationResult>[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const requireHeld = async (action: 'acquire' | 'renew'): Promise<void> => {
      if ((await request(action)).held) return;
      clearInterval(timer);
      throw new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST);
    };
    const admission = await request('acquire');
    if (!admission.held)
      throw new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST);
    const confirm = (): Promise<void> => requireHeld('renew');
    timer = setInterval(() => {
      // A missed reply leaves ownership unknown. Only held:false stops renewals.
      void confirm().catch(() => undefined);
    }, PLUGIN_MUTATION_HOLD_MS / 3);
    timer.unref();
    return await withCodexInstallRoute(
      admission.codexHost
        ? async (command) => {
            const settling = command.kind === 'settle';
            const budget = settling
              ? PLUGIN_MUTATION_WAIT_MS + CALL_MS
              : 180_000;
            const response = send({
              action: 'codex',
              ticket,
              command,
              _meta: {
                deadlineAt: new Date(Date.now() + budget).toISOString(),
              },
            });
            if (settling) settlements.push(response);
            const reply = await response;
            if (!reply.outcome)
              throw new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST);
            return reply.outcome;
          }
        : undefined,
      () => operation(confirm),
    );
  } finally {
    const release = async (): Promise<void> => {
      clearInterval(timer);
      // Also withdraw a lost acquire reply. A lost release expires with the
      // ticket and must not turn a completed mutation into a retry.
      await request('release').catch(() => undefined);
    };
    // Preserve the caller's 30s unknown result. Keep renewing until every
    // late install has answered settle, so release cannot overtake it.
    if (settlements.length) void Promise.allSettled(settlements).then(release);
    else await release();
  }
}

export async function runDaemonPluginMutation<T>(
  operation: () => Promise<T>,
): Promise<T> {
  if (
    !DAEMON_PLUGIN_MUTATION_PLATFORMS[hostPlatformOperatingSystem()] ||
    getElectronDaemonHealth().isLatched()
  )
    throw unreachable();
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('../canopy-runtime/electron-daemon-access');
  const { canonicalDataRoot, authorityId } =
    await getElectronDaemonFilesContext().catch(() => {
      throw unreachable();
    });
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
    throw new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.catalog.plugin.mutation.dataRootMismatch',
      message:
        "The background service uses another data folder, so this change can't be made now.",
      retry: { kind: 'never' },
    });
  const { client } = await getElectronDaemonConnections()
    .get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:catalog-plugin-writes',
        interfaceKind: 'desktop',
        authorityId,
        grants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      },
      lifetime.signal,
    )
    .catch(() => {
      throw unreachable();
    });
  return withPluginMutationTicket(
    (params) =>
      client.instruction('core.catalog.plugin.mutation', params, {
        signal: client.signal,
      }),
    async (confirm) => {
      // An already-running legacy callback cannot be revoked when its socket
      // or daemon dies. This crash-reclaimable fence rejects overlap across
      // epochs. It never grants admission: reconfirm the ticket inside it.
      const directory = join(canonicalDataRoot, 'locks', 'plugin-mutation');
      await ensurePrivateLockDirectory(directory);
      return withOwnerLockFile(
        join(directory, 'active.lock'),
        async () => {
          await confirm();
          return operation();
        },
        {
          maxWaitMs: 250,
          pollMs: 250,
          timeoutMessage: 'A previous plugin mutation is still running.',
        },
      );
    },
  );
}
