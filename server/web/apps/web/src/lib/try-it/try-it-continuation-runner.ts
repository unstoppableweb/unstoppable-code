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
import { withDeadline } from '@/lib/remote-control/safe-fetch';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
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
  markTryItSendFailed,
  ownsStagedTryItDraft,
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
  /** A page of the chat's conversation over the web core (CAN-6924). */
  readConversationPage: (
    chatId: string,
    cursor?: string,
  ) => Promise<TryItConversationPage>;
}

/**
 * The REST conversation body for one page, or why there is none: a v1 chat,
 * a chat this account may not read (`gone`), a failed read, or a read that
 * cannot start yet (the connection or the chat's scope is not there).
 */
export type TryItConversationPage =
  | { readonly page: unknown }
  | { readonly refused: 'v1' | 'gone' | 'unknown' | 'not-ready' };

/**
 * `readConversationPage` over the page's web core connection, at the chat's
 * scope. Waits (`not-ready`) while either is not there yet, including before
 * the connection exists. A chat the account's loaded shell lacks (`absent`)
 * is `gone`, as the route's 404 was.
 */
export async function readTryItConversationPage(
  connection: WebCoreConnection | null,
  scope:
    | { readonly workspaceId: string; readonly worktreeId: string }
    | 'absent'
    | null,
  chatId: string,
  cursor?: string,
): Promise<TryItConversationPage> {
  if (
    connection === null ||
    scope === null ||
    connection.getSnapshot().state !== 'online'
  )
    return { refused: 'not-ready' };
  if (scope === 'absent') return { refused: 'gone' };
  const reply = await connection.invoker.request(
    'core.chat.conversation.page',
    {
      scope: { workspaceId: scope.workspaceId, worktreeId: scope.worktreeId },
      chatId,
      ...(cursor === undefined ? {} : { cursor }),
    },
  );
  if (reply.ok)
    return isRecord(reply.value) && 'page' in reply.value
      ? { page: reply.value.page }
      : { refused: 'unknown' };
  const { kind, details } = reply.error;
  if (
    kind === 'failed_precondition' &&
    isRecord(details) &&
    details.reason === 'conversation_v1'
  )
    return { refused: 'v1' };
  // The connection dropped or timed out: wait for the next one, as offline.
  if (kind === 'unavailable') return { refused: 'not-ready' };
  return {
    refused:
      kind === 'not_found' || kind === 'permission_denied' ? 'gone' : 'unknown',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * How long each request the runner makes inside the chat's lock may take,
 * body included. A request past it rejects, so the run fails retryably and
 * releases the lock instead of queueing every later run for the chat behind
 * a hung request (CAN-10299).
 */
export const TRY_IT_REQUEST_TIMEOUT_MS = 15_000;

/** One backend request under the runner's deadline, with its JSON body when `ok`. */
function requestBackend(
  path: string,
  init: RequestInit,
  readBody = true,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  return withDeadline(TRY_IT_REQUEST_TIMEOUT_MS, undefined, async (signal) => {
    const response = await fetchBackendUrl(path, { ...init, signal });
    const body: unknown =
      response.ok && readBody ? await response.json() : null;
    return { ok: response.ok, status: response.status, body };
  });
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
  // The catalog load is shared with other readers, so the deadline ends this
  // run's wait without aborting it.
  const catalog = await withDeadline(TRY_IT_REQUEST_TIMEOUT_MS, undefined, () =>
    fetchCloudCapabilityCatalog({ scope: accountKey, forceRefresh: true }),
  );
  if (!catalog) return 'unknown';
  const next: RemoteControlChatTabPluginSelections = {
    ...current,
    unresolvedCapabilities: (current.unresolvedCapabilities ?? []).filter(
      (entry) => !sameTryItCapability(entry, capability),
    ),
  };
  if (capability.kind === 'mcp') {
    const response = await requestBackend('/cloud/mcp-connections', {
      cache: 'no-store',
    });
    const connections = accountMcpConnectionsOf(response.status, response.body);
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
  readPage: WebTryItRunnerPorts['readConversationPage'],
): Promise<boolean | 'unknown' | 'v1' | 'not-ready' | 'gone'> {
  const chatId = record.destinationChatId ?? record.sourceChatId;
  let cursor: string | undefined;
  const visited = new Set<string>();
  do {
    const read = await readPage(chatId, cursor);
    if (!current()) return 'unknown';
    if ('refused' in read) {
      // A v1 destination can't take the turn and its transcript isn't read on
      // the web (CAN-6924): the caller stops before staging anything.
      if (read.refused === 'v1')
        return cursor === undefined ? read.refused : 'unknown';
      // Not readable yet, on any page: the caller waits to run again.
      if (read.refused === 'not-ready') return 'not-ready';
      return read.refused;
    }
    const body = read.page;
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

const running = new Map<string, Promise<void>>();
/** The one pending follow-up per chat, with the latest trigger's ports. */
const followUps = new Map<string, WebTryItRunnerPorts>();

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
  if (active) {
    // A trigger during a run gets one fresh run after it (its ports read the
    // live account, record and scope); later triggers collapse into it.
    if (!followUps.has(sourceChatId))
      void active
        .catch(() => undefined)
        .then(() => {
          const next = followUps.get(sourceChatId);
          followUps.delete(sourceChatId);
          return next && runWebTryItContinuation(sourceChatId, next);
        })
        .catch(() => markTryItSendFailed(sourceChatId));
    followUps.set(sourceChatId, ports);
    return active;
  }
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

/**
 * Whether an owned-chat GET's status says this account can no longer reach
 * the chat: forbidden, not found or gone. Every other status, server errors
 * included, leaves the chat's fate unknown.
 */
function isChatGoneStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 410;
}

/**
 * A setup-required record waits in its own chat for account setup. Once that
 * chat is deleted, New Task shows its notice with nothing to act on, so the
 * record fails as handoff-blocked, as a pending record does, and the notice
 * offers a retry (CAN-10281). A chat the shell still lists, a shell not yet
 * loaded, or a probe that does not answer that the chat is gone keeps it.
 */
async function retireOrphanedSetup(
  sourceChatId: string,
  record: WebTryItContinuation,
  accountKey: string,
  ports: WebTryItRunnerPorts,
): Promise<void> {
  const owner = ports.current();
  if (
    (record.destinationChatId ?? sourceChatId) !== sourceChatId ||
    owner.shell === null ||
    owner.sharedChatIds.has(sourceChatId) ||
    owner.shell.chatSummaries.some(
      (chat) => cloudExternalIdOf(chat.chatId) === sourceChatId,
    )
  )
    return;
  const expected = JSON.stringify(record);
  let status: number;
  try {
    ({ status } = await requestBackend(
      `/cloud/chats/${encodeURIComponent(sourceChatId)}`,
      { cache: 'no-store' },
      false,
    ));
  } catch {
    // Unanswered: the record stays as it is for the next run.
    return;
  }
  if (!isChatGoneStatus(status)) return;
  await afterCurrentTask();
  const now = ports.current();
  if (pageHidden || !now.signedIn || now.accountKey !== accountKey) return;
  updateTryItContinuation(sourceChatId, record.requestId, (saved) =>
    JSON.stringify(saved) === expected
      ? { ...saved, status: 'failed', failure: 'handoff-blocked' }
      : saved,
  );
}

async function run(
  sourceChatId: string,
  ports: WebTryItRunnerPorts,
): Promise<void> {
  let record = readTryItContinuation(sourceChatId);
  const owner = ports.current();
  const accountKey = owner.accountKey;
  if (
    record?.status === 'setup-required' &&
    accountKey &&
    owner.signedIn &&
    record.destinationAccountKey === accountKey
  ) {
    await retireOrphanedSetup(sourceChatId, record, accountKey, ports);
    return;
  }
  if (
    !record ||
    !accountKey ||
    !owner.signedIn ||
    record.status === 'completed' ||
    record.status === 'setup-required' ||
    // Only a signed-in launch's own record, bound to its account, runs.
    record.destinationAccountKey !== accountKey
  )
    return;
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
    const receipt = await reconcile(
      record,
      accountKey,
      current,
      ports.readConversationPage,
    );
    // Not readable yet: the hook runs it again as the page settles.
    if (receipt === true || receipt === 'not-ready' || !current()) return;
    if (receipt === 'v1') {
      await fail('handoff-blocked');
      return;
    }
    const destination = record.destinationChatId ?? sourceChatId;
    // The conversation was never read when it is `gone`: a fresh run reads it
    // once the chat's scope is there, so nothing stages from this one and its
    // body is not needed.
    const response = await requestBackend(
      `/cloud/chats/${encodeURIComponent(destination)}`,
      { cache: 'no-store' },
      receipt !== 'gone',
    );
    if (!current()) return;
    if (!response.ok) {
      if (!isChatGoneStatus(response.status)) {
        await fail('send-failed');
        return;
      }
      await fail('handoff-blocked');
      return;
    }
    if (receipt === 'gone') return;
    const body = response.body;
    const summary = ports
      .current()
      .shell?.chatSummaries.find(
        (chat) => cloudExternalIdOf(chat.chatId) === destination,
      );
    // Wait for shell hydration; retry is keyed by shell readiness in the hook.
    if (!summary?.workspaceLocalId || !summary.worktreeLocalId) return;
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
    const staged = await requestBackend(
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
    const accepted = tryItCapabilityFields(staged.body);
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
  } catch {
    await fail(
      readTryItContinuation(sourceChatId)?.status === 'sending'
        ? 'acceptance-uncertain'
        : 'send-failed',
    );
  }
}
