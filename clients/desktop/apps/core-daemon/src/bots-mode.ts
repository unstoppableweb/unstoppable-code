import { CanopyOperationError } from '@canopy/core-runtime';
import { readBotModeInForce } from '@canopy/core-runtime/node/bots/mode';
import type { BotModeReader } from '@canopy/core-runtime/node/bots/module';
import { BotRegistryError } from '@canopy/core-runtime/node/bots/registry-store';
import {
  readCloudAccountAccess,
  type CloudAccountAuthority,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { DaemonConfigReadService } from './config-reads';
import type { DaemonShareTargetReads } from './pipeline-share-targets';

export function createDaemonBotModeReader({
  workspace,
  authority,
  reads,
  readPreferences,
  isPreferenceLoadFailed,
}: {
  workspace: DaemonWorkspaceContextStore | undefined;
  authority: CloudAccountAuthority | undefined;
  reads: DaemonShareTargetReads | undefined;
  readPreferences: DaemonConfigReadService['readTyped'];
  isPreferenceLoadFailed: () => boolean;
}): BotModeReader {
  return async (botId, ctx, readBot) => {
    if (!workspace) throw new BotRegistryError('storage_failed');
    const changed = new AbortController();
    const invalidate = (): void => changed.abort();
    const offAccount = authority?.onAccountChanged(invalidate);
    const offCustody = authority?.onCustodyInvalidated?.(invalidate);
    try {
      const [held, account] = await Promise.all([
        workspace.hold((current) => Promise.resolve(current)),
        authority && readCloudAccountAccess(authority),
      ]);
      if (
        held.accountUnavailable ||
        (account &&
          (account.kind !== 'ok' || account.accountId !== held.accountId))
      )
        throw new BotRegistryError('storage_failed');
      const { context: selected, organizations } = held.snapshot;
      const [stored, prefs] = await Promise.all([
        readBot(organizations.map((org) => org.id.toLowerCase())),
        readPreferences(),
      ]);
      if (prefs.authority === 'unreadable')
        throw new BotRegistryError('storage_failed');
      const result = await readBotModeInForce({
        context: stored.context ?? selected,
        selected,
        scopeConfirmed: stored.scopeConfirmed,
        preferencesFailed: isPreferenceLoadFailed(),
        organizations,
        botMode:
          botId === APP_ADVISOR_BOT_ID
            ? prefs.preferences.appAdvisorBotMode
            : stored.botMode,
        personalDefault: prefs.preferences.defaultBotMode,
        readOrganizations: async () => {
          if (
            !reads ||
            !account?.accountId ||
            !account.hasCredential ||
            account.sessionExpired
          )
            return null;
          return reads
            .read(
              {
                ...ctx,
                metadata: {
                  ...ctx.metadata,
                  expectedCloudAccountId: account.accountId,
                },
                signal: AbortSignal.any([ctx.signal, changed.signal]),
              },
              account.credentialGeneration,
              '/organizations',
              new URLSearchParams({ limit: '100' }),
              5_000,
              'once',
            )
            .catch((error: unknown) => {
              if (
                error instanceof CanopyOperationError &&
                error.payload.code === 'core.pipeline.shared.accountMismatch'
              )
                throw new BotRegistryError('storage_failed');
              return null;
            });
        },
      });
      const latest = authority && (await readCloudAccountAccess(authority));
      if (
        changed.signal.aborted ||
        !workspace.isCurrent(held) ||
        (latest &&
          (latest.kind !== 'ok' ||
            latest.accountId !== account?.accountId ||
            latest.credentialGeneration !== account?.credentialGeneration))
      )
        throw new BotRegistryError('storage_failed');
      return result;
    } finally {
      offAccount?.();
      offCustody?.();
    }
  };
}
