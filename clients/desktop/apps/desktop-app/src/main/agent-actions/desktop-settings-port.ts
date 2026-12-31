import { executeDesktopAiGateway } from './desktop-ai-gateway';
import type {
  AgentActionCall,
  AgentSettingsOpenResult,
  AgentSettingsPort,
} from '@canopy/agent-actions';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { SettingsRoute } from '@canopy/protocol/settings';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import {
  sendToWindowDetailed,
  type SendableBrowserWindow,
} from '../lib/window-send';

export type DesktopSettingsAccount =
  | { status: 'signed_in'; organizationIds: readonly string[] | null }
  | { status: 'signed_out' }
  | { status: 'unavailable' };

export interface DesktopSettingsPortDeps {
  readAccount(): Promise<DesktopSettingsAccount>;
  getWindow(
    call: AgentActionCall<CanopyInjectedToolRuntime>,
  ): SendableBrowserWindow | null;
  opensSignedOut?(route: SettingsRoute): boolean;
}

export async function readDesktopSettingsAccount(): Promise<DesktopSettingsAccount> {
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') return { status: 'unavailable' };
  const entry = read.entry;
  const rawId: unknown = entry?.account?.id;
  const accountId = typeof rawId === 'string' ? rawId.trim() : '';
  if (entry === null || isGuestAccount(entry) || accountId === '')
    return { status: 'signed_out' };
  if (!entry.organizations)
    return { status: 'signed_in', organizationIds: null };
  const organizationIds = entry.organizations.map(
    (organization) => organization.id,
  );
  if (entry.personalOrganizationId)
    organizationIds.push(entry.personalOrganizationId);
  return { status: 'signed_in', organizationIds };
}

export function createDesktopSettingsPort(
  deps: DesktopSettingsPortDeps,
): AgentSettingsPort<CanopyInjectedToolRuntime> {
  return {
    open: async (
      route: SettingsRoute,
      call: AgentActionCall<CanopyInjectedToolRuntime>,
    ): Promise<AgentSettingsOpenResult> => {
      let account: DesktopSettingsAccount;
      try {
        account = await deps.readAccount();
      } catch {
        account = { status: 'unavailable' };
      }
      if (
        account.status === 'signed_out' &&
        deps.opensSignedOut?.(route) !== true
      )
        return { status: 'rejected', reason: 'signed_out' };
      if (account.status === 'unavailable')
        return { status: 'rejected', reason: 'unavailable' };
      if (route.scope === 'organization') {
        if (account.status === 'signed_out')
          return { status: 'rejected', reason: 'signed_out' };
        if (account.organizationIds === null)
          return { status: 'rejected', reason: 'unavailable' };
        if (!account.organizationIds.includes(route.organizationId))
          return { status: 'rejected', reason: 'organization_not_member' };
      }
      const delivery = sendToWindowDetailed(
        deps.getWindow(call),
        IPC_CHANNELS.accountOrganizationSettingsOpen,
        route,
      );
      return delivery.delivered
        ? { status: 'opened' }
        : { status: 'rejected', reason: 'unavailable' };
    },
  };
}

export const desktopSettingsPort: AgentSettingsPort<CanopyInjectedToolRuntime> =
  {
    ...createDesktopSettingsPort({
      readAccount: readDesktopSettingsAccount,
      opensSignedOut: (route) =>
        route.scope === 'account' && route.page === 'ai-gateway',
      getWindow: (call) =>
        call.host.worktreeActionRuntime?.getWindow() ??
        call.host.settingsWindow?.() ??
        null,
    }),
    aiGatewayEnabled: () => true,
    aiGateway: executeDesktopAiGateway,
  };
