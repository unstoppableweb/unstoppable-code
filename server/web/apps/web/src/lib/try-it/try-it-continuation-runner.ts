import { type TryItCapability } from '@canopy/protocol/try-it';
import { mergeTryItCapabilitySelections } from '@canopy/protocol/try-it/staging';
import {
  sameTryItCapability,
  tryItAccountMcpSelection,
} from '@canopy/protocol/try-it/continuation';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { isCapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import { fetchCloudCapabilityCatalog } from '@/lib/cloud-client/cloud-capability-catalog';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { accountMcpConnectionsOf } from '@/lib/remote-control/cloud-mcp-service';
import {
  acknowledgeGuestTryItReceipt,
  peekGuestDraft,
} from '@/lib/guest-draft-store';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import {
  consumeTryItAuthIntent,
  ownsStagedTryItDraft,
  peekTryItAuthIntent,
  readTryItContinuation,
  settleTryItContinuationReceipt,
  updateTryItContinuation,
  withoutTryItFailure,
  type WebTryItContinuation,
} from './try-it-continuation-store';

export interface WebTryItRunnerPorts {
  current: () => {
    accountKey?: string;
    signedIn: boolean;
    shell: RemoteControlSessionShellState | null;
    sharedChatIds: ReadonlySet<string>;
  };
  sendCommand: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<{ error?: unknown }>;
  navigate: (href: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The same small narrowing helper handles GET summaries and PUT responses. */
export function tryItCapabilityFields(value: unknown): {
  selections: RemoteControlChatTabPluginSelections;
  unavailable: ReturnType<typeof unavailableFields>;
} | null {
  if (!isRecord(value) || value.capabilitySelections === undefined) return null;
  const parsed = parsePluginSelectionsInput(value.capabilitySelections);
  const unavailable = unavailableFields(value.capabilityUnavailable);
  return parsed.ok && unavailable !== null
    ? { selections: parsed.selections, unavailable }
    : null;
}
function unavailableFields(
  value: unknown,
): import('@canopy/protocol/capability-bundle').CapabilityUnavailable[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every(isCapabilityUnavailable)
    ? value
    : null;
}

function targetSelected(
  capability: TryItCapability,
  fields: NonNullable<ReturnType<typeof tryItCapabilityFields>>,
  selections: RemoteControlChatTabPluginSelections,
): boolean {
  if (
    fields.selections.unresolvedCapabilities?.some((entry) =>
      sameTryItCapability(entry, capability),
    )
  )
    return false;
  if (
    capability.kind === 'plugin' &&
    fields.unavailable?.some(
      (entry) =>
        entry.ref.via.kind === 'plugin' &&
        entry.ref.via.marketplaceId === capability.sourceId &&
        entry.ref.via.pluginName === capability.catalogId,
    )
  )
    return false;
  if (capability.kind === 'mcp') {
    const ref = selections.mcpServerRefs?.find(
      (entry) => entry.serverId === capability.catalogId,
    );
    return (
      ref !== undefined &&
      fields.selections.mcpServerRefs?.some(
        (entry) =>
          entry.serverId === ref.serverId && entry.configId === ref.configId,
      ) === true &&
      !fields.unavailable?.some(
        (entry) =>
          entry.ref.kind === 'mcpServer' &&
          entry.ref.serverId === ref.serverId &&
          entry.ref.configId === ref.configId,
      )
    );
  }
  if (capability.kind === 'plugin')
    return (
      fields.selections.pluginRefs.some(
        (entry) =>
          entry.marketplaceId === capability.sourceId &&
          entry.pluginName === capability.catalogId,
      ) &&
      !fields.unavailable?.some(
        (entry) =>
          entry.ref.kind === 'plugin' &&
          entry.ref.marketplaceId === capability.sourceId &&
          entry.ref.pluginName === capability.catalogId,
      )
    );
  return (
    fields.selections.skillRefs.some(
      (entry) =>
        entry.sourceId === capability.sourceId &&
        entry.skillName === capability.catalogId,
    ) &&
    !fields.unavailable?.some(
      (entry) =>
        entry.ref.kind === 'skill' &&
        entry.ref.sourceId === capability.sourceId &&
        entry.ref.skillName === capability.catalogId,
    )
  );
}

async function resolveSelections(
  record: WebTryItContinuation,
  current: RemoteControlChatTabPluginSelections,
  accountKey: string,
): Promise<RemoteControlChatTabPluginSelections | null | 'unknown'> {
  const capability = record.capability;
  const catalog = await fetchCloudCapabilityCatalog({
    scope: accountKey,
    forceRefresh: true,
  });
  if (!catalog) return 'unknown';
  const next: RemoteControlChatTabPluginSelections = {
    ...current,
    unresolvedCapabilities: (current.unresolvedCapabilities ?? []).filter(
      (entry) => !sameTryItCapability(entry, capability),
    ),
  };
  if (capability.kind === 'mcp') {
    const response = await fetchBackendUrl('/cloud/mcp-connections', {
      cache: 'no-store',
    });
    const connections = accountMcpConnectionsOf(
      response.status,
      response.ok ? await response.json() : null,
    );
    if (connections === null) return 'unknown';
    const ref = tryItAccountMcpSelection(capability, connections);
    if (
      !ref ||
      !catalog.mcpServers.some(
        (entry) =>
          entry.serverId === ref.serverId &&
          entry.configId === ref.configId &&
          entry.connectionState !== 'desktop_only' &&
          entry.connectionEnabled !== false,
      )
    )
      return null;
    next.mcpServerRefs = [
      ...(current.mcpServerRefs ?? []).filter(
        (entry) => entry.serverId !== ref.serverId,
      ),
      ref,
    ];
  } else if (capability.kind === 'plugin') {
    if (
      !catalog.plugins.some(
        (entry) =>
          entry.marketplaceId === capability.sourceId &&
          entry.pluginName === capability.catalogId,
      )
    )
      return null;
    next.pluginRefs = [
      ...current.pluginRefs.filter(
        (entry) =>
          entry.marketplaceId !== capability.sourceId ||
          entry.pluginName !== capability.catalogId,
      ),
      { marketplaceId: capability.sourceId, pluginName: capability.catalogId },
    ];
  } else {
    if (
      !catalog.skills.some(
        (entry) =>
          entry.sourceId === capability.sourceId &&
          entry.skillName === capability.catalogId,
      )
    )
      return null;
    next.skillRefs = [
      ...current.skillRefs.filter(
        (entry) =>
          entry.sourceId !== capability.sourceId ||
          entry.skillName !== capability.catalogId,
      ),
      { sourceId: capability.sourceId, skillName: capability.catalogId },
    ];
  }
  return next;
}

/** Only canonical server responses enter this path; optimistic shell rows do not. */
async function reconcile(
  record: WebTryItContinuation,
  accountKey: string,
  current: () => boolean,
): Promise<boolean | 'unknown'> {
  const chatId = record.destinationChatId ?? record.sourceChatId;
  let cursor: string | undefined;
  const visited = new Set<string>();
  do {
    const query = new URLSearchParams({
      limit: '100',
      ...(cursor ? { cursor } : {}),
    });
    const response = await fetchBackendUrl(
      `/cloud/chats/${encodeURIComponent(chatId)}/conversation?${query}`,
      { cache: 'no-store' },
    );
    if (!current()) return 'unknown';
    if (!response.ok) {
      if (
        cursor === undefined &&
        response.status === 409 &&
        (await isLegacyProtocolMismatch(response))
      )
        return current()
          ? reconcileLegacy(record, accountKey, chatId, current)
          : 'unknown';
      return [403, 404, 410].includes(response.status) ? false : 'unknown';
    }
    const body: unknown = await response.json();
    if (
      cursor === undefined &&
      (!isRecord(body) || !isRecord(body.actor) || body.actor.isOwner !== true)
    )
      return 'unknown';
    if (
      !isRecord(body) ||
      !Array.isArray(body.messages) ||
      !Array.isArray(body.turns)
    )
      return 'unknown';
    if (
      body.messages.some(
        (message: unknown) =>
          isRecord(message) &&
          message.role === 'USER' &&
          message.clientRequestId === record.requestId,
      ) &&
      body.turns.some(
        (turn: unknown) =>
          isRecord(turn) && turn.clientRequestId === record.requestId,
      )
    )
      return settleReceipt(record, accountKey, chatId, current);
    if (body.hasMoreHistory !== true) return false;
    if (
      typeof body.historyCursor !== 'string' ||
      visited.has(body.historyCursor)
    )
      return 'unknown';
    cursor = body.historyCursor;
    visited.add(cursor);
  } while (cursor);
  return false;
}

function settleReceipt(
  record: WebTryItContinuation,
  accountKey: string,
  chatId: string,
  current: () => boolean,
): true | 'unknown' {
  if (!current()) return 'unknown';
  if (
    ownsStagedTryItDraft(
      record,
      peekGuestDraft(CHAT_SHELL_SESSION_ID),
      accountKey,
    )
  )
    acknowledgeGuestTryItReceipt(
      CHAT_SHELL_SESSION_ID,
      record.requestId,
      accountKey,
    );
  settleTryItContinuationReceipt({
    accountKey,
    chatId,
    requestId: record.requestId,
  });
  return true;
}

async function isLegacyProtocolMismatch(response: Response): Promise<boolean> {
  try {
    const body: unknown = await response.json();
    return (
      isRecord(body) &&
      body.code === 'AGENT_CONVERSATION_PROTOCOL_MISMATCH' &&
      isRecord(body.metadata) &&
      body.metadata.protocolVersion === 1
    );
  } catch {
    return false;
  }
}

/**
 * V1 has no turns list. Its owner-only transcript's matching USER row is the
 * receipt; an unreadable transcript never stands in for an empty one.
 */
async function reconcileLegacy(
  record: WebTryItContinuation,
  accountKey: string,
  chatId: string,
  current: () => boolean,
): Promise<boolean | 'unknown'> {
  let body: unknown;
  try {
    const response = await fetchBackendUrl(
      `/cloud/chats/${encodeURIComponent(chatId)}/messages`,
      { cache: 'no-store' },
    );
    if (!current()) return 'unknown';
    if (!response.ok)
      return [403, 404, 410].includes(response.status) ? false : 'unknown';
    body = await response.json();
  } catch {
    return 'unknown';
  }
  if (!current() || !isRecord(body) || !Array.isArray(body.messages))
    return 'unknown';
  const messages: unknown[] = body.messages;
  if (
    !messages.every(
      (message) =>
        isRecord(message) &&
        typeof message.role === 'string' &&
        ['USER', 'ASSISTANT', 'SYSTEM', 'TOOL'].includes(message.role) &&
        (message.clientRequestId === undefined ||
          (typeof message.clientRequestId === 'string' &&
            message.clientRequestId.length > 0)),
    )
  )
    return 'unknown';
  return messages.some(
    (message) =>
      isRecord(message) &&
      message.role === 'USER' &&
      message.clientRequestId === record.requestId,
  )
    ? settleReceipt(record, accountKey, chatId, current)
    : false;
}

const running = new Map<string, Promise<void>>();

/**
 * Whether this page is unloading. A reload or navigation cancels the page's
 * in-flight requests; that ends this run, it is not a failed continuation,
 * and the next page load resumes the untouched record.
 */
let pageHidden = false;
let pageLifecycleBound = false;
function bindPageLifecycle(): void {
  if (pageLifecycleBound || typeof window === 'undefined') return;
  pageLifecycleBound = true;
  window.addEventListener('pagehide', () => {
    pageHidden = true;
  });
  window.addEventListener('pageshow', () => {
    pageHidden = false;
  });
}

/**
 * Resolves after the current task. Navigation cancels requests in the same
 * task that dispatches `pagehide`, possibly before this module's listener
 * runs; after one task the page is either gone or known to be hidden.
 */
function afterCurrentTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** Web Locks serializes tabs; the server's stable create/turn IDs own acceptance. */
export function runWebTryItContinuation(
  sourceChatId: string,
  ports: WebTryItRunnerPorts,
): Promise<void> {
  bindPageLifecycle();
  const active = running.get(sourceChatId);
  if (active) return active;
  const work = async (): Promise<void> => {
    if (!navigator.locks) {
      const saved = readTryItContinuation(sourceChatId);
      if (saved?.destinationAccountKey)
        updateTryItContinuation(sourceChatId, saved.requestId, (record) => ({
          ...record,
          status: 'failed',
          failure: 'handoff-blocked',
        }));
      return;
    }
    await navigator.locks.request(`canopy:try-it:${sourceChatId}`, async () =>
      run(sourceChatId, ports),
    );
  };
  const promise = work().finally(() => {
    running.delete(sourceChatId);
  });
  running.set(sourceChatId, promise);
  return promise;
}

async function run(
  sourceChatId: string,
  ports: WebTryItRunnerPorts,
): Promise<void> {
  let record = readTryItContinuation(sourceChatId);
  const owner = ports.current();
  const accountKey = owner.accountKey;
  if (
    !record ||
    !accountKey ||
    !owner.signedIn ||
    record.status === 'completed' ||
    record.status === 'setup-required' ||
    record.failure === 'authentication-cancelled' ||
    record.failure === 'authentication-failed' ||
    (record.destinationAccountKey !== undefined &&
      record.destinationAccountKey !== accountKey)
  )
    return;
  const intent = peekTryItAuthIntent();
  const armed =
    intent?.requestId === record.requestId &&
    intent.chatExternalId === sourceChatId &&
    intent.sourceAccountKey === record.sourceAccountKey;
  if (!record.destinationAccountKey && !armed) return;
  const requestId = record.requestId;
  const current = (): boolean => {
    const now = ports.current();
    const saved = readTryItContinuation(sourceChatId);
    return (
      !pageHidden &&
      now.signedIn &&
      now.accountKey === accountKey &&
      saved?.requestId === requestId &&
      JSON.stringify(saved) === expectedRecord &&
      (saved.destinationAccountKey === undefined ||
        saved.destinationAccountKey === accountKey) &&
      saved.status !== 'completed'
    );
  };
  const fail = async (
    failure:
      | 'handoff-blocked'
      | 'send-failed'
      | 'capability-unavailable'
      | 'acceptance-uncertain',
  ): Promise<void> => {
    await afterCurrentTask();
    if (current())
      updateTryItContinuation(sourceChatId, requestId, (saved) =>
        saved.status === 'failed' &&
        saved.failure === 'send-failed' &&
        failure === 'acceptance-uncertain'
          ? saved
          : { ...saved, status: 'failed', failure },
      );
  };
  if (owner.sharedChatIds.has(record.destinationChatId ?? sourceChatId)) return;
  record = updateTryItContinuation(sourceChatId, requestId, (saved) => ({
    ...saved,
    destinationAccountKey: accountKey,
  }));
  if (!record) return;
  const expectedRecord = JSON.stringify(record);
  try {
    const receipt = await reconcile(record, accountKey, current);
    if (receipt === true || !current()) return;
    const destination = record.destinationChatId ?? sourceChatId;
    const response = await fetchBackendUrl(
      `/cloud/chats/${encodeURIComponent(destination)}`,
      { cache: 'no-store' },
    );
    if (!current()) return;
    if (!response.ok) {
      if (![403, 404, 410].includes(response.status)) {
        await fail('send-failed');
        return;
      }
      await fail('handoff-blocked');
      return;
    }
    const body: unknown = await response.json();
    const summary = ports
      .current()
      .shell?.chatSummaries.find(
        (chat) => cloudExternalIdOf(chat.chatId) === destination,
      );
    const chat = isRecord(body) ? body.chat : null;
    // The owned-chat GET is lightweight. Its successful ownership check lets
    // us use the same account's hydrated workspace selections, which it omits.
    // An explicitly malformed selection still fails closed.
    const fields = tryItCapabilityFields(
      isRecord(chat) &&
        chat.externalId === destination &&
        chat.capabilitySelections === undefined
        ? {
            capabilitySelections: summary?.pluginSelectionsDetail,
            capabilityUnavailable: summary?.capabilityBundles?.unavailable,
          }
        : chat,
    );
    if (!fields) {
      await fail('capability-unavailable');
      return;
    }
    // Wait for shell hydration; retry is keyed by shell readiness in the hook.
    if (!summary?.workspaceLocalId || !summary.worktreeLocalId) return;
    const selections = await resolveSelections(
      record,
      fields.selections,
      accountKey,
    );
    if (!current()) return;
    if (selections === 'unknown') {
      await fail('capability-unavailable');
      return;
    }
    if (selections === null) {
      updateTryItContinuation(sourceChatId, requestId, (saved) => ({
        ...withoutTryItFailure(saved),
        status: 'setup-required',
      }));
      return;
    }
    const latestSelections =
      ports
        .current()
        .shell?.chatSummaries.find(
          (entry) => cloudExternalIdOf(entry.chatId) === destination,
        )?.pluginSelectionsDetail ?? fields.selections;
    const capability = record.capability;
    const merged = mergeTryItCapabilitySelections(
      latestSelections,
      {
        collectionIds: [],
        skillRefs: selections.skillRefs.filter(
          (entry) =>
            capability.kind === 'skill' &&
            entry.sourceId === capability.sourceId &&
            entry.skillName === capability.catalogId,
        ),
        pluginRefs: selections.pluginRefs.filter(
          (entry) =>
            capability.kind === 'plugin' &&
            entry.marketplaceId === capability.sourceId &&
            entry.pluginName === capability.catalogId,
        ),
        mcpServerRefs: selections.mcpServerRefs?.filter(
          (entry) =>
            capability.kind === 'mcp' &&
            entry.serverId === capability.catalogId,
        ),
      },
      capability,
    );
    const staged = await fetchBackendUrl(
      `/cloud/chats/${encodeURIComponent(destination)}/capabilities`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pluginSelections: merged }),
      },
    );
    if (!current()) return;
    if (!staged.ok) {
      await fail('send-failed');
      return;
    }
    const accepted = tryItCapabilityFields(await staged.json());
    if (!accepted || !targetSelected(record.capability, accepted, selections)) {
      await fail('capability-unavailable');
      return;
    }
    if (!current()) return;
    updateTryItContinuation(sourceChatId, requestId, (saved) => ({
      ...withoutTryItFailure(saved),
      status: 'completed',
      selectionResolution: { accountKey, chatId: destination, requestId },
    }));
    consumeTryItAuthIntent(requestId);
  } catch {
    await fail(
      readTryItContinuation(sourceChatId)?.status === 'sending'
        ? 'acceptance-uncertain'
        : 'send-failed',
    );
  }
}
