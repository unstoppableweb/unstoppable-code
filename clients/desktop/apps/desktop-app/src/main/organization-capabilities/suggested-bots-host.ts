import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  memberSuggestedBots,
  type MemberSuggestedBotsView,
  type OrganizationSuggestedBotsView,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CatalogSuggestedBotsHideParams,
  CatalogSuggestedBotsHideResult,
} from '@canopy/protocol/canopy-core';
import type {
  RemoteSuggestedBotsReply,
  RemoteSuggestedBotsRequest,
} from '@canopy/protocol/remote-control/suggested-bots';
import { getWorkspaceScopingContext } from '../lib/workspace-context-service';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { sendToWebContents } from '../lib/web-contents-send';
import { isBotsExperimentEnabled } from '../bots/gate';
import {
  hideSuggestedBotInDaemon,
  type CuratedFailClosedOptions,
} from '../lib/daemon-mcp-curated-route';
import {
  createOrganizationSuggestedBotsService,
  type OrganizationSuggestedBotsService,
  type SuggestedBotsContext,
} from './suggested-bots';
import {
  createWebCoreOrganizationCapabilityCalls,
  hideSuggestedBot,
} from './web-core-calls';

let service: OrganizationSuggestedBotsService | null = null;

let sequence = 0;

export interface MemberViewDeps {
  readonly botsEnabled: () => boolean;
  readonly addedCloudBotIds: () => Promise<ReadonlySet<string> | null>;
}

const productionDeps: MemberViewDeps = {
  botsEnabled: isBotsExperimentEnabled,
  async addedCloudBotIds() {
    try {
      const { listCloudBotIdsHere } =
        await import('../bots/share/main-bot-share-import');
      return new Set(
        (await listCloudBotIdsHere()).map((id) => id.toLowerCase()),
      );
    } catch {
      return null;
    }
  },
};

export async function memberView(
  view: OrganizationSuggestedBotsView,
  deps: MemberViewDeps = productionDeps,
): Promise<MemberSuggestedBotsView> {
  sequence += 1;
  const numbered = sequence;
  if (!deps.botsEnabled() || view.bots.length === 0)
    return { ...view, bots: [], sequence: numbered };
  return {
    ...memberSuggestedBots(view, await deps.addedCloudBotIds()),
    sequence: numbered,
  };
}

function broadcast(view: MemberSuggestedBotsView): void {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed())
      sendToWebContents(
        window.webContents,
        IPC_CHANNELS.organizationSuggestedBotsChanged,
        view,
      );
}

async function selectedContext(): Promise<SuggestedBotsContext> {
  const account = await readCanopyCloudAccountWithStatus().catch(() => null);
  const entry = account?.status === 'ok' ? account.entry : null;
  const scope = getWorkspaceScopingContext();
  const organizationId =
    scope?.kind === 'organization' ? scope.organizationId : null;
  return {
    accountId: entry?.account?.id ?? null,
    organizationId,
    organizationName:
      entry?.organizations?.find(
        (organization) => organization.id === organizationId,
      )?.name ?? null,
  };
}

function productionService(): OrganizationSuggestedBotsService {
  if (service) return service;
  const calls = createWebCoreOrganizationCapabilityCalls();
  service = createOrganizationSuggestedBotsService({
    read: (organizationId) => calls.organizationDefaults(organizationId),
    context: selectedContext,
    onChanged: (view) => {
      void memberView(view)
        .then(broadcast)
        .catch(() => undefined);
    },
  });
  return service;
}

export async function listOrganizationSuggestedBots(): Promise<MemberSuggestedBotsView> {
  return memberView(await productionService().list());
}

export async function listSuggestedBotsForBrowser(
  request: RemoteSuggestedBotsRequest,
): Promise<RemoteSuggestedBotsReply> {
  const calls = createWebCoreOrganizationCapabilityCalls();
  const reader = createOrganizationSuggestedBotsService({
    read: (organizationId) => calls.organizationDefaults(organizationId),
    async context() {
      const { accountId } = await selectedContext();
      return {
        accountId: accountId === request.expectedAccountId ? accountId : null,
        organizationId: request.organizationId,
        organizationName: null,
      };
    },
    onChanged: () => undefined,
  });
  try {
    const { bots } = await memberView(await reader.list());
    return { bots: bots.map(({ botId, name }) => ({ botId, name })) };
  } catch {
    return { bots: [] };
  }
}

export function refreshOrganizationSuggestedBots(organizationId: string): void {
  void productionService()
    .refreshOrganization(organizationId)
    .catch(() => undefined);
}

export function rebroadcastOrganizationSuggestedBots(): void {
  void listOrganizationSuggestedBots()
    .then(broadcast)
    .catch(() => undefined);
}

export async function hideOrganizationSuggestedBot(
  params: CatalogSuggestedBotsHideParams,
  options: CuratedFailClosedOptions = {},
): Promise<CatalogSuggestedBotsHideResult> {
  if (!isBotsExperimentEnabled())
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: "Bots aren't available.",
      retry: { kind: 'never' },
    });
  const { expectedAccountId, ...request } = params;
  const context = await selectedContext();
  if (
    expectedAccountId === undefined ||
    context.accountId !== expectedAccountId ||
    context.organizationId !== request.organizationId
  )
    throw new CanopyOperationError({
      kind: 'conflict',
      message:
        'The account or organization changed since the suggestions were read.',
      retry: { kind: 'never' },
    });
  let failure: unknown = null;
  let result: CatalogSuggestedBotsHideResult | null = null;
  try {
    result = await hideSuggestedBotInDaemon(
      { ...request, expectedAccountId },
      () => hideSuggestedBot(expectedAccountId, request),
      options,
    );
  } catch (error) {
    failure = error;
  }
  const suggestions = productionService();
  void suggestions
    .refreshOrganization(request.organizationId)
    .catch(() => undefined)
    .then(() => suggestions.list())
    .then((read) => memberView(read))
    .then(broadcast)
    .catch(() => undefined);
  if (result !== null) return result;
  throw failure instanceof CanopyClientError
    ? new CanopyOperationError(failure.payload)
    : failure;
}
