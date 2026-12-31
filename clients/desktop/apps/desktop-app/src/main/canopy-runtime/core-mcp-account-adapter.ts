import { dialog } from 'electron';
import {
  mcpAccountConnectFingerprint,
  type McpAccountConnectResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import { connectMcpAccount, type CopyToCloudDeps } from '../mcp/copy-to-cloud';
import type { DesktopDomainAdapter } from './desktop-runtime';

const defaultDeps: CopyToCloudDeps = {
  accountEnabled: () => false,
  copyOnDaemon: async (params, expectedCloudAccountId, handoff) =>
    (
      await import('../lib/daemon-mcp-account-route')
    ).copyDeviceMcpServerOnDaemon(params, expectedCloudAccountId, handoff),
  signedInAccountId: async () => {
    const { resolveCanopyCloudCredentialContext } =
      await import('../canopy-cloud/client');
    return (await resolveCanopyCloudCredentialContext()).account?.id ?? null;
  },
  openSignIn: async ({ authorizationUrl, signInPath }, accountId) => {
    const [{ resolveCanopyCloudCredentialContext }, { openAccountMcpSignIn }] =
      await Promise.all([
        import('../canopy-cloud/client'),
        import('../canopy-cloud/mcp-connections'),
      ]);
    const credentials = await resolveCanopyCloudCredentialContext();
    await openAccountMcpSignIn(
      authorizationUrl,
      signInPath ?? null,
      credentials.account?.id === accountId ? credentials : null,
    );
  },
  connectionsChanged: () => {
    void import('../canopy-cloud/mcp-connections').then(
      ({ accountMcpConnectionsChanged }) => accountMcpConnectionsChanged(),
    );
  },
  connectOnDaemon: async (params, expectedCloudAccountId, handoff) =>
    (await import('../lib/daemon-mcp-account-route')).connectMcpAccountOnDaemon(
      params,
      expectedCloudAccountId,
      handoff,
    ),
  curatedServer: async (serverKey) => {
    const { readCachedCuratedMcpServers } =
      await import('../mcp/curated-catalog');
    const entry = (await readCachedCuratedMcpServers())?.servers.find(
      (server) => server.key === serverKey,
    );
    return entry === undefined
      ? null
      : {
          name: entry.name,
          url: entry.url,
          urlOptions: (entry.urlOptions ?? []).map((option) => option.url),
          ...(entry.oauthHints?.tokenUrl === undefined
            ? {}
            : { tokenUrl: entry.oauthHints.tokenUrl }),
        };
  },
  confirmSecretsLeave: async (request) => {
    const [{ confirmSecretsLeave }, { getMainWindow }, cloud] =
      await Promise.all([
        import('../mcp/confirm-secrets-leave'),
        import('../lib/main-window-focus'),
        import('../canopy-cloud/client'),
      ]);
    return confirmSecretsLeave(request, {
      mainWindow: getMainWindow,
      account: async () => {
        const { account } = await cloud.resolveCanopyCloudCredentialContext();
        const label = account?.email ?? account?.name;
        return account?.id && label ? { id: account.id, label } : null;
      },
      showMessageBox: (window, options) =>
        dialog.showMessageBox(window, options),
    });
  },
};

export function createCoreMcpAccountAdapter(
  deps: Partial<CopyToCloudDeps> & { accountEnabled: () => boolean },
): DesktopDomainAdapter {
  const resolved: CopyToCloudDeps = { ...defaultDeps, ...deps };
  const outcomes = new KeyedOutcomes<McpAccountConnectResult>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This request key was already used for another connection.',
        retry: { kind: 'never' },
      }),
  });
  return {
    instructions: {
      'core.integration.mcpAccount.connect': (params, context) =>
        outcomes.run(context, mcpAccountConnectFingerprint(params), () =>
          connectMcpAccount(resolved, params, context),
        ),
    },
  };
}
