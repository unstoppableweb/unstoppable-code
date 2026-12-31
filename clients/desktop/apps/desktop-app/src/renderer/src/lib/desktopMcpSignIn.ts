import {
  createMcpSignInSessions,
  type McpSignInTarget,
} from '@canopy/app-state/mcp-sign-in';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import {
  canopyCloudAccountIdentity,
  isConclusiveAccountRead,
} from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { DEFAULT_MCP_HTTP_AUTH_HANDLER } from '@canopy/desktop-shared/types';
import { getMcpHttpAuthDefault } from '@canopy/execution-engine/lib/mcp-http-auth';
import type {
  McpServerDataView,
  McpServerFileView,
  SaveMcpServerRequest,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  InstalledItemMutationResult,
  UninstallInstalledItemRequest,
} from '@canopy/protocol/installed-items';
import { deviceServerDeletedWithIncompleteCleanup } from '@canopy/ui-shared/lib';

export interface DesktopMcpInstall {
  catalogKey: string;
  desktopOnly: boolean;
  defaults: McpServerDataView;
  onNewSave?: (receipt: DesktopMcpSaveReceipt) => void | Promise<void>;
}

export interface DesktopMcpSaveReceipt {
  target: McpSignInTarget;
  canApply: () => Promise<boolean>;
  harnessInstallReceipt?: string;
}

export const desktopMcpSignIn = createMcpSignInSessions<DesktopMcpInstall>(
  {
    async save({ accountId, input, signal }) {
      const [index, identity] = await Promise.all([
        window.mcpServers.loadIndex(),
        window.api.loadCanopyCloudAccount(),
      ]);
      if (
        signal.aborted ||
        !isConclusiveAccountRead(identity) ||
        (identity.account?.id ?? null) !== accountId
      )
        return { kind: 'unavailable' };
      const matches = flattenMcpServerRows(index.servers).filter(
        (row) => row.curatedKey === input.catalogKey,
      );
      if (!input.desktopOnly && matches.some((row) => row.scope === 'account'))
        return { kind: 'unavailable' };
      const existing = matches.find(
        (row) => row.scope !== 'account' && row.updatedAt !== '',
      );
      const onNewSave = input.onNewSave;
      const saved =
        existing || !onNewSave
          ? undefined
          : await window.mcpServers.saveServer(input.defaults, {
              harnessInstallAccountId: accountId,
            });
      const { server } =
        saved ??
        (existing
          ? await window.mcpServers.loadServer(existing.id)
          : await window.mcpServers.saveServer(input.defaults));
      const config = server.configs.find((item) => item.enabled);
      if (server.definition.type !== 'http' || !config)
        return { kind: 'unavailable' };
      const target = { serverId: server.definition.id, configId: config.id };
      if (!existing && onNewSave) {
        const savedDefinition = stableStringify(server.definition);
        const savedConfig = stableStringify(config);
        const savedIdentity = canopyCloudAccountIdentity(identity);
        const configurationIsCurrent = async (): Promise<boolean> => {
          const { server: current } = await window.mcpServers.loadServer(
            target.serverId,
          );
          return (
            stableStringify(current.definition) === savedDefinition &&
            stableStringify(
              current.configs.find(
                (item) => item.enabled && item.id === target.configId,
              ),
            ) === savedConfig
          );
        };
        const canApply = async (): Promise<boolean> => {
          try {
            if (!(await configurationIsCurrent())) return false;
            const account = await window.api.loadCanopyCloudAccount();
            return (
              isConclusiveAccountRead(account) &&
              (account.account?.id ?? null) === accountId &&
              canopyCloudAccountIdentity(account) === savedIdentity &&
              (await configurationIsCurrent())
            );
          } catch (error) {
            reportClientAppError(error);
            return false;
          }
        };
        void Promise.resolve()
          .then(() =>
            onNewSave({
              target,
              canApply,
              harnessInstallReceipt: saved?.harnessInstallReceipt,
            }),
          )
          .catch(reportClientAppError);
      }
      if (signal.aborted) return { kind: 'unavailable' };
      const handler =
        getMcpHttpAuthDefault(server.definition, existing, null) ??
        (await window.api.loadPreferences()).mcpHttpAuthDefaultHandler ??
        DEFAULT_MCP_HTTP_AUTH_HANDLER;
      if (signal.aborted || handler !== 'canopy')
        return { kind: 'unavailable' };
      return { kind: 'saved', target };
    },
    async start({
      target,
      accountId,
      attemptId,
      deadlineMs,
      configurationRevision,
      rejectedRevision,
    }) {
      const result = await window.mcpServers.startOAuthLogin({
        ...target,
        attemptId,
        expectedAccountId: accountId,
        startDeadlineMs: deadlineMs,
        configurationRevision,
        ...(rejectedRevision === undefined
          ? {}
          : { rejectedOAuthTokenRevision: rejectedRevision }),
      });
      if (result.status === 'started')
        return { kind: 'authorization_required' };
      if (result.status !== 'completed') return { kind: result.status };
      if (result.completion === 'already_authorized')
        return { kind: 'already_authorized' };
      if (result.completion === 'no_auth_required')
        return { kind: 'no_auth_needed' };
      return { kind: 'authorized' };
    },
    async poll({ attemptId }) {
      const status = await window.mcpServers.pollOAuthLogin({ attemptId });
      if (status === 'completed') return { kind: 'authorized' };
      if (status === 'unknown') return { kind: 'uncertain' };
      return { kind: status };
    },
    cancel: ({ attemptId }) =>
      window.mcpServers.cancelOAuthLogin({ attemptId }),
    async verify({
      accountId,
      target,
      deadlineMs,
      configurationRevision,
      signal,
    }) {
      if (signal.aborted) return { kind: 'failed' };
      const verificationId = crypto.randomUUID();
      const cancel = (): void => {
        void window.mcpServers
          .cancelOAuthLogin({ verificationId })
          .catch(reportClientAppError);
      };
      signal.addEventListener('abort', cancel, { once: true });
      const result = await window.mcpServers
        .verifyOAuthConnection({
          ...target,
          verificationId,
          expectedAccountId: accountId,
          deadlineMs,
          ...(configurationRevision === undefined
            ? {}
            : { configurationRevision }),
        })
        .finally(() => signal.removeEventListener('abort', cancel));
      if (result.status === 'ready')
        return {
          kind: 'usable',
          tools: result.tools,
          usedAuthorization: result.usedAuthorization,
          expiresAtMs: result.expiresAtMs,
        };
      if (result.status === 'needs_auth')
        return {
          kind: 'authorization_required',
          configurationRevision: result.configurationRevision,
          rejectedRevision: result.rejectedOAuthTokenRevision,
        };
      return { kind: result.status };
    },
  },
  { createKey: () => crypto.randomUUID() },
);

export async function saveDesktopMcpServer(
  data: SaveMcpServerRequest,
): Promise<McpServerFileView> {
  const result = await window.mcpServers.saveServer(data);
  desktopMcpSignIn.invalidateServer(result.server.definition.id);
  return result;
}

export async function deleteDesktopMcpServer(serverId: string): Promise<void> {
  await window.mcpServers.deleteServer(serverId);
  desktopMcpSignIn.invalidateServer(serverId);
}

export async function uninstallDesktopInstalledItem(
  request: UninstallInstalledItemRequest,
): Promise<InstalledItemMutationResult> {
  const { target } = request;
  const result = await window.installedItems.uninstall(request);
  if (
    target.kind === 'mcp-server' &&
    (result.removed.some(
      (removed) =>
        removed.kind === 'mcp-server' && removed.serverId === target.serverId,
    ) ||
      deviceServerDeletedWithIncompleteCleanup(result, target))
  )
    desktopMcpSignIn.invalidateServer(target.serverId);
  return result;
}
