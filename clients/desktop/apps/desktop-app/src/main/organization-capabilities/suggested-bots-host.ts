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

/** The app's suggested Bots service (CAN-9817): one per process. */
let service: OrganizationSuggestedBotsService | null = null;

/** Numbers every member view (CAN-9818, rule N); readers keep the highest. */
let sequence = 0;

/** Cloud Bots already on this computer, by id; null when they can't be read. */
export interface MemberViewDeps {
  readonly botsEnabled: () => boolean;
  readonly addedCloudBotIds: () => Promise<ReadonlySet<string> | null>;
}

const productionDeps: MemberViewDeps = {
  botsEnabled: isBotsExperimentEnabled,
  async addedCloudBotIds() {
    try {
      // Loaded on use: the share importer reaches the Bot store, which
      // loads after the organization capabilities this module serves.
      const { listCloudBotIdsHere } =
        await import('../bots/share/main-bot-share-import');
      // Rule D: live and archived copies, as the Add dialog counts them,
      // and the Bots shared from here.
      return new Set(
        (await listCloudBotIdsHere()).map((id) => id.toLowerCase()),
      );
    } catch {
      return null;
    }
  },
};

/**
 * The member's view of `view` (CAN-9818): rule V narrows the suggestions to
 * those neither hidden nor added on this computer, and with Labs Bots off
 * there are none. Numbered when it starts, so a view whose copies were read
 * before a newer one's never replaces it.
 */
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
  // The organization the window's sidebar scopes to, if one.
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

/** The selected organization's suggested Bots as the Bots list shows them. */
export async function listOrganizationSuggestedBots(): Promise<MemberSuggestedBotsView> {
  return memberView(await productionService().list());
}

/**
 * The suggestions for web Remote Control's Bots list (CAN-9877), by the same
 * rule V, as ids and names only. The browser names its own organization, so
 * this reads for that one instead of the one this computer's window scopes
 * to, with the signed-in account's credential, and only while that account is
 * the browser's. It reads fresh each time, so a Hide made in the browser is
 * gone from its next read; it never touches this computer's kept list and
 * never broadcasts, so the cue can't cause another. Any doubt or failure
 * answers none.
 */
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

/**
 * Reads the suggestions again with the organization's shared set: called
 * wherever organization capabilities refresh. A failure keeps the last list.
 */
export function refreshOrganizationSuggestedBots(organizationId: string): void {
  void productionService()
    .refreshOrganization(organizationId)
    .catch(() => undefined);
}

/**
 * Tells every window the member's list again (CAN-9818, rule D): an Add
 * writes the copy's provenance after it creates the Bot, so the list is
 * narrowed again once the Add has answered.
 */
export function rebroadcastOrganizationSuggestedBots(): void {
  void listOrganizationSuggestedBots()
    .then(broadcast)
    .catch(() => undefined);
}

/**
 * `core.catalog.suggestedBots.hide` on the desktop dispatcher (CAN-9818):
 * the member's own Hide, sent to the organization's hosted web core. Rule A:
 * only for the account (`expectedAccountId`, required here) and organization
 * the member's list was read for, with that account's credential; otherwise
 * nothing is sent. Whatever the outcome, the list is then read again in the
 * background and sent to every window, so a hide that committed but lost its
 * reply still takes the row away. `failClosed` (a window's Hide) refuses a
 * daemon outage instead of sending the Hide from main (CAN-9913).
 */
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
    // CAN-9911: core-daemon sends it with its own credential for this
    // account; main sends it only when the daemon declines before sending.
    result = await hideSuggestedBotInDaemon(
      { ...request, expectedAccountId },
      () => hideSuggestedBot(expectedAccountId, request),
      options,
    );
  } catch (error) {
    failure = error;
  }
  // In the background: the reply answers inside the relay's deadline, and
  // the row the renderer took away stays away once the re-read lands.
  const suggestions = productionService();
  void suggestions
    .refreshOrganization(request.organizationId)
    .catch(() => undefined)
    .then(() => suggestions.list())
    .then((read) => memberView(read))
    .then(broadcast)
    .catch(() => undefined);
  if (result !== null) return result;
  // The web core's typed answer, retry directive included, as it gave it.
  throw failure instanceof CanopyClientError
    ? new CanopyOperationError(failure.payload)
    : failure;
}
