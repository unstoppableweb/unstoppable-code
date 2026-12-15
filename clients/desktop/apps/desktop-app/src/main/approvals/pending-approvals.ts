import { randomUUID } from 'node:crypto';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals/approval-requests';
import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
  ApprovalRuleTarget,
  ApprovalSecretInputRequest,
} from '@canopy/desktop-shared/types';
import {
  CORE_APPROVAL_PENDING_MAX_VERDICTS,
  CORE_APPROVAL_PENDING_MESSAGE_MAX,
  CoreApprovalRuleTargetSchema,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingVerdict,
} from '@canopy/protocol/canopy-core';
import type { ApprovalPendingHost } from '../canopy-runtime/daemon-approval-pending-route';
import { rendererContentsOf } from '../lib/renderer-surface';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { SendableBrowserWindow } from '../lib/window-send';
import { sameApprovalRuleTarget } from './approval-decision-validation';
import {
  getApprovalAuthorityRevision,
  onApprovalAuthorityRevision,
} from './rule-revisions';

// Pending tool approvals live in the core-daemon broker (CAN-6995 S4,
// CAN-9909). Electron main is its only host and its only client: it opens
// each request, keeps this registry of what it opened, decides which window
// may answer, and forwards answers the daemon then settles. OS prompts and
// window ownership never leave main.

export interface PendingApprovalIdentity {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** The card a request shows, as main built it (desktop rule targets intact). */
export type PendingApprovalPresentation = Omit<
  ApprovalRequestEvent,
  'requestId' | 'policyRevision'
>;

export interface ApprovalResponder {
  /** Stable id of the answering sender, for replay detection. */
  readonly id: string;
  /** The actual sender first, followed by any window it acts for. */
  readonly owners: readonly object[];
  /**
   * A remote controller's bridge answers (CAN-7865): it settles only a
   * chat's approval, with the rule the host builds (`remoteDecision`).
   */
  readonly remote?: boolean;
  /**
   * Rechecked right before the answer is forwarded, after every await: false
   * once a remote controller's pairing is gone or its bridge closed.
   */
  readonly stillAuthorized?: () => boolean;
}

interface PendingEntry {
  readonly requestId: string;
  readonly sessionKey: string;
  readonly identity: PendingApprovalIdentity;
  readonly presentation: PendingApprovalPresentation;
  readonly getWindow: () => SendableBrowserWindow | null;
  readonly localWindowOnly: boolean;
  /** Re-runs this request's policy under the current authority revision. */
  readonly revalidate: () => Promise<ApprovalRevalidation>;
  /**
   * The broker the request opens on; every answer goes there. Null while
   * the host is being chosen: nothing is open yet, so no answer is sent.
   */
  host: ApprovalPendingHost | null;
  /** Aborts the pending core.approval.pending.open instruction. */
  readonly abort: AbortController;
  /** Set once the open instruction is sent; revise verdicts cover it from then. */
  opened: boolean;
  /** The daemon policy revision of the card last delivered; null before one. */
  policyRevision: number | null;
  /** Whether that card's send reached the window. */
  windowDelivered: boolean;
  /** Sends the card to the window again; true when the send reached it. */
  readonly redeliver: (policyRevision: number) => boolean;
  /** The decision main forwarded last, with its desktop rule target. */
  answer: ApprovalPromptDecision | null;
  /** Answers to one request are forwarded one at a time. */
  answering: Promise<unknown>;
}

const pendingMap = new Map<string, PendingEntry>();
const changeListeners = new Set<(identity: PendingApprovalIdentity) => void>();

// One-use secret consumers: registered for a pending secret-input card and
// called once the daemon's open returns its secret. Never logged or stored.
const secretConsumers = new Map<string, (secret: string) => void>();

interface RememberedAnswer {
  readonly responderId: string;
  readonly behavior: ApprovalPromptDecision['behavior'];
  readonly scope: ApprovalPromptDecision['scope'];
  readonly botAlwaysAllow: ApprovalPromptDecision['botAlwaysAllow'];
}

/** Accepted answers kept for replay detection, oldest evicted first. */
const SETTLED_ANSWER_MEMORY = 256;
const settledAnswers = new Map<string, RememberedAnswer>();

function notify(identity: PendingApprovalIdentity): void {
  queueMicrotask(() => {
    for (const listener of Array.from(changeListeners)) {
      try {
        listener(identity);
      } catch {
        // A summary subscriber must not interrupt approval delivery or settling.
      }
    }
  });
}

/** Called by requestApprovalDecision before it opens the request in the daemon. */
export function registerPendingApproval(entry: {
  requestId: string;
  sessionKey: string;
  presentation: PendingApprovalPresentation;
  getWindow: () => SendableBrowserWindow | null;
  localWindowOnly: boolean;
  revalidate: () => Promise<ApprovalRevalidation>;
  redeliver: (policyRevision: number) => boolean;
  host: ApprovalPendingHost | null;
  abort: AbortController;
}): void {
  const { projectId, worktreeId, chatId } = entry.presentation;
  const identity = { projectId, worktreeId, chatId };
  pendingMap.set(entry.requestId, {
    ...entry,
    identity,
    opened: false,
    policyRevision: null,
    windowDelivered: false,
    answer: null,
    answering: Promise.resolve(),
  });
  notify(identity);
}

/** The broker the request opens on, once chosen; it is kept until it settles. */
export function bindPendingApprovalHost(
  requestId: string,
  host: ApprovalPendingHost,
): void {
  const entry = pendingMap.get(requestId);
  if (entry && entry.host === null) entry.host = host;
}

/** The open instruction is about to be sent. */
export function markApprovalOpened(requestId: string): void {
  const entry = pendingMap.get(requestId);
  if (entry) entry.opened = true;
}

/** The daemon delivered the card at this policy revision; `shown` when it reached the window. */
export function markApprovalDelivered(
  requestId: string,
  policyRevision: number,
  shown: boolean,
): void {
  const entry = pendingMap.get(requestId);
  if (!entry) return;
  entry.policyRevision = policyRevision;
  entry.windowDelivered = shown;
}

/**
 * An allow needs a card the window received. Otherwise the card is sent
 * again and this allow refused; a later allow after a successful send counts.
 */
function cardReachedWindow(entry: PendingEntry): boolean {
  if (entry.windowDelivered) return true;
  if (entry.policyRevision !== null) {
    entry.windowDelivered = entry.redeliver(entry.policyRevision);
  }
  return false;
}

/**
 * The decision main forwarded for a request, when it matches the settled
 * one: it keeps the desktop rule target the protocol decision cannot carry.
 */
export function forwardedApprovalDecision(
  requestId: string,
  settled: { behavior: string; scope: string },
): ApprovalPromptDecision | null {
  const answer = pendingMap.get(requestId)?.answer ?? null;
  return answer !== null &&
    answer.behavior === settled.behavior &&
    answer.scope === settled.scope
    ? answer
    : null;
}

/** Called by requestApprovalDecision once the daemon open call returned. */
export function markApprovalSettled(requestId: string): void {
  const entry = pendingMap.get(requestId);
  pendingMap.delete(requestId);
  secretConsumers.delete(requestId);
  if (entry) notify(entry.identity);
}

/** Subscribe to pending approval changes (pending/settled transitions). */
export function subscribePendingApprovalChanges(
  listener: (identity: PendingApprovalIdentity) => void,
): () => void {
  changeListeners.add(listener);
  return () => void changeListeners.delete(listener);
}

function sameIdentity(
  a: PendingApprovalIdentity,
  b: PendingApprovalIdentity,
): boolean {
  return (
    a.projectId === b.projectId &&
    a.worktreeId === b.worktreeId &&
    a.chatId === b.chatId
  );
}

export function hasPendingApprovalForChat(
  identity: PendingApprovalIdentity,
): boolean {
  for (const entry of pendingMap.values()) {
    if (sameIdentity(entry.identity, identity)) return true;
  }
  return false;
}

/** True while an approval of this session is open and not being cancelled. */
export function hasPendingApprovalForSession(sessionKey: string): boolean {
  for (const entry of pendingMap.values()) {
    if (entry.sessionKey === sessionKey && !entry.abort.signal.aborted)
      return true;
  }
  return false;
}

export function hasPendingApprovalsForSession(sessionKey: string): boolean {
  return hasPendingApprovalForSession(sessionKey);
}

/** Cancels a single pending approval by aborting its open instruction. */
export function cancelApproval(requestId: string, reason: string): boolean {
  const entry = pendingMap.get(requestId);
  if (!entry) return false;
  secretConsumers.delete(requestId);
  entry.abort.abort(reason);
  return true;
}

/** Cancels all pending approvals belonging to a session. */
export function rejectAllApprovalsForSession(
  sessionKey: string,
  reason = 'session_destroyed',
): void {
  for (const entry of Array.from(pendingMap.values())) {
    if (entry.sessionKey === sessionKey) entry.abort.abort(reason);
  }
}

/** One-use callback for a pending secret-input card, kept out of its presentation. */
export function registerApprovalSecretConsumer(
  requestId: string,
  consumer: (secret: string) => void,
): boolean {
  if (
    pendingMap.get(requestId)?.presentation.secretInput === undefined ||
    secretConsumers.has(requestId)
  ) {
    return false;
  }
  secretConsumers.set(requestId, consumer);
  return true;
}

/** Called by requestApprovalDecision when the daemon open returns a secret. */
export function callApprovalSecretConsumer(
  requestId: string,
  secret: string,
): void {
  const consume = secretConsumers.get(requestId);
  if (!consume) return;
  secretConsumers.delete(requestId);
  consume(secret);
}

/**
 * Whether these owners may answer the request: the renderer its window shows
 * now (so App Advisor's hosted view and a replacement window qualify), or a
 * Remote Control bridge acting for it. A local-window-only request accepts
 * the owning renderer itself and nothing acting for it.
 */
function ownersMayAnswer(
  entry: PendingEntry,
  owners: readonly object[],
): boolean {
  const window = entry.getWindow();
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
    return false;
  }
  const contents = rendererContentsOf(window.webContents);
  return entry.localWindowOnly
    ? owners[0] === contents
    : owners.includes(contents);
}

/** Open requests these owners may answer, each with its delivered policy revision. */
export function pendingApprovalRequests(
  owners: readonly object[],
): ApprovalRequestEvent[] {
  const result: ApprovalRequestEvent[] = [];
  for (const entry of pendingMap.values()) {
    if (
      entry.abort.signal.aborted ||
      entry.policyRevision === null ||
      !ownersMayAnswer(entry, owners)
    ) {
      continue;
    }
    result.push({
      ...entry.presentation,
      requestId: entry.requestId,
      policyRevision: entry.policyRevision,
    });
  }
  return result;
}

/**
 * What a remote controller's answer may settle (CAN-7865), or null to refuse
 * it. Only an approval that belongs to a chat: a non-chat prompt, such as a
 * cloud MCP server's reach-back, is answered only on this computer. Never a
 * project or global rule, nor Always allow Bot changes, and a session rule is built from the request
 * itself: a target the caller sends must name the same thing, and a request
 * with no rule to offer refuses it. A secret prompt only fails closed: a
 * Deny once, never an Allow or a rule.
 */
function remoteDecision(
  entry: PendingEntry,
  decision: ApprovalPromptDecision,
): ApprovalPromptDecision | null {
  if (decision.scope === 'project' || decision.scope === 'global') return null;
  // CAN-9953: turned on only at this computer.
  if (decision.botAlwaysAllow !== undefined) return null;
  if (entry.localWindowOnly) return null;
  const request = entry.presentation;
  if (request.surface === 'non-chat') return null;
  if (
    request.secretInput !== undefined &&
    (decision.behavior !== 'deny' || decision.scope !== 'once')
  )
    return null;
  if (decision.scope === 'once') return decision;
  const target = request.suggestedTarget;
  if (
    target === undefined ||
    (decision.target !== undefined &&
      !sameApprovalRuleTarget(decision.target, target))
  )
    return null;
  return { ...decision, target };
}

/** The protocol form of a desktop rule target, or undefined when it has none. */
function protocolTargetOf(
  target: ApprovalRuleTarget | undefined,
): CoreApprovalPendingDecision['target'] {
  if (target === undefined) return undefined;
  const parsed = CoreApprovalRuleTargetSchema.safeParse(target);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The decision as it crosses to the daemon. A desktop file-write target names
 * a path where the protocol names a root and pattern, so it stays in main
 * (`forwardedApprovalDecision`); the broker settles on behavior and scope.
 */
export function toProtocolDecision(
  decision: ApprovalPromptDecision,
): CoreApprovalPendingDecision {
  const target = protocolTargetOf(decision.target);
  return {
    behavior: decision.behavior,
    scope: decision.scope,
    ...(target !== undefined ? { target } : {}),
    // The broker's copy is bounded; main keeps the full reason
    // (`forwardedApprovalDecision`).
    ...(decision.message !== undefined
      ? { message: clampMessage(decision.message) }
      : {}),
    ...(decision.stopTurn !== undefined ? { stopTurn: decision.stopTurn } : {}),
  };
}

function clampMessage(message: string): string {
  if (message.length <= CORE_APPROVAL_PENDING_MESSAGE_MAX) return message;
  let end = CORE_APPROVAL_PENDING_MESSAGE_MAX - 1;
  const code = message.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${message.slice(0, end)}…`;
}

/** A settled protocol decision as main uses it; targets main cannot name are dropped. */
export function fromProtocolDecision(
  decision: CoreApprovalPendingDecision,
): ApprovalPromptDecision {
  const target = decision.target;
  let desktopTarget: ApprovalRuleTarget | undefined;
  switch (target?.kind) {
    case 'command':
      desktopTarget = { kind: 'command', pattern: target.pattern };
      break;
    case 'mcp':
      desktopTarget = {
        kind: 'mcp',
        server: target.server,
        ...(target.tool !== undefined ? { tool: target.tool } : {}),
      };
      break;
    case 'network':
      desktopTarget = { kind: 'network', host: target.host };
      break;
    case 'tool':
      desktopTarget = { kind: 'tool', toolName: target.toolName };
      break;
    case 'browser-upload':
      desktopTarget =
        target.location === undefined
          ? { kind: 'browser-upload', origin: target.origin }
          : undefined;
      break;
    default:
      desktopTarget = undefined;
  }
  return {
    behavior: decision.behavior,
    scope: decision.scope,
    ...(desktopTarget !== undefined ? { target: desktopTarget } : {}),
    ...(decision.message !== undefined ? { message: decision.message } : {}),
    ...(decision.stopTurn !== undefined ? { stopTurn: decision.stopTurn } : {}),
  };
}

function rememberAnswer(
  requestId: string,
  responderId: string,
  decision: ApprovalPromptDecision,
): void {
  settledAnswers.set(requestId, {
    responderId,
    behavior: decision.behavior,
    scope: decision.scope,
    botAlwaysAllow: decision.botAlwaysAllow,
  });
  while (settledAnswers.size > SETTLED_ANSWER_MEMORY) {
    const oldest = settledAnswers.keys().next();
    if (oldest.done) break;
    settledAnswers.delete(oldest.value);
  }
}

/** A retry of the answer that settled a request repeats its result. */
function isReplay(
  requestId: string,
  responderId: string,
  decision: ApprovalPromptDecision,
): boolean {
  const answer = settledAnswers.get(requestId);
  return (
    answer !== undefined &&
    answer.responderId === responderId &&
    answer.behavior === decision.behavior &&
    answer.scope === decision.scope &&
    answer.botAlwaysAllow === decision.botAlwaysAllow
  );
}

/**
 * Forwards one answer to the daemon, after any answer already in flight for
 * the request. An allow first waits until the daemon holds main's current
 * policy revision, so a card shown before a rule change cannot be allowed.
 * Every check that an await could invalidate runs again right before the
 * daemon call.
 */
function forwardAnswer(
  entry: PendingEntry,
  responderId: string,
  decision: ApprovalPromptDecision,
  stillEligible: () => boolean,
  send: (
    host: ApprovalPendingHost,
    stillEligible: () => boolean,
  ) => Promise<{ settled: boolean }>,
): Promise<boolean> {
  const run = entry.answering.then(async (): Promise<boolean> => {
    // An allow is fenced to the authority revision the broker acknowledged.
    // A rule saved after that (even in the await that delivers it, or while
    // the daemon session is set up, before its revise reaches the broker)
    // refuses the allow; the fence is checked again immediately before
    // dispatch.
    const fence =
      decision.behavior === 'allow' ? await acknowledgedRevision() : null;
    if (decision.behavior === 'allow' && fence === null) return false;
    const eligible = (): boolean =>
      (fence === null || getApprovalAuthorityRevision() === fence) &&
      stillEligible();
    if (pendingMap.get(entry.requestId) !== entry) {
      return isReplay(entry.requestId, responderId, decision);
    }
    const { host } = entry;
    if (host === null || !eligible()) return false;
    entry.answer = decision;
    let settled = false;
    try {
      // The route checks eligibility again once its daemon session is up,
      // immediately before the answer is dispatched.
      settled = (await send(host, eligible)).settled;
    } catch {
      // A refused or failed forward settles nothing.
      settled = false;
    } finally {
      if (!settled && entry.answer === decision) entry.answer = null;
    }
    if (settled) rememberAnswer(entry.requestId, responderId, decision);
    return settled;
  });
  entry.answering = run.catch(() => undefined);
  return run;
}

/**
 * The authority revision the broker acknowledged, once main's live revision
 * equals it; null when authority keeps moving.
 */
async function acknowledgedRevision(): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const synced = await syncApprovalPolicyToDaemon();
    if (getApprovalAuthorityRevision() === synced) return synced;
  }
  return null;
}

/** Shared checks of a client answer; null refuses it. */
function clientAnswer(
  requestId: string,
  decision: ApprovalPromptDecision,
  responder: ApprovalResponder,
  identity: PendingApprovalIdentity,
): { entry: PendingEntry; decision: ApprovalPromptDecision } | null {
  const entry = pendingMap.get(requestId);
  if (!entry || !sameIdentity(entry.identity, identity)) return null;
  // A secret-input card is allowed only with its secret.
  if (
    decision.behavior === 'allow' &&
    entry.presentation.secretInput !== undefined
  ) {
    return null;
  }
  if (!ownersMayAnswer(entry, responder.owners)) return null;
  // CAN-9953: only on the card main offered it on.
  if (
    decision.botAlwaysAllow !== undefined &&
    entry.presentation.offersBotAlwaysAllow !== true
  ) {
    return null;
  }
  const settled =
    responder.remote === true ? remoteDecision(entry, decision) : decision;
  if (settled === null) return null;
  if (settled.behavior === 'allow' && !cardReachedWindow(entry)) return null;
  return { entry, decision: settled };
}

function stillEligibleFor(
  entry: PendingEntry,
  responder: ApprovalResponder,
): () => boolean {
  return () =>
    (responder.stillAuthorized?.() ?? true) &&
    ownersMayAnswer(entry, responder.owners);
}

/** A client's answer: true when it settled the request or repeats the answer that did. */
export async function resolveApproval(
  requestId: string,
  decision: ApprovalPromptDecision,
  responder: ApprovalResponder,
  identity: PendingApprovalIdentity,
  policyRevision: number | undefined,
): Promise<boolean> {
  const answer = clientAnswer(requestId, decision, responder, identity);
  if (answer === null) return isReplay(requestId, responder.id, decision);
  const { entry } = answer;
  return forwardAnswer(
    entry,
    responder.id,
    answer.decision,
    stillEligibleFor(entry, responder),
    (host, eligible) =>
      host.respond(
        {
          requestId,
          ...entry.identity,
          decision: toProtocolDecision(answer.decision),
          policyRevision: policyRevision ?? null,
          // Each answer is its own attempt: a refused allow may be retried
          // from a re-delivered card.
          _meta: { idempotencyKey: `ipc:${requestId}:${randomUUID()}` },
        },
        eligible,
      ),
  );
}

const DISMISS: ApprovalPromptDecision = { behavior: 'deny', scope: 'once' };

/** A client closing the card: Deny once, under the same checks as an answer. */
export async function dismissApproval(
  requestId: string,
  responder: ApprovalResponder,
  identity: PendingApprovalIdentity,
): Promise<boolean> {
  const answer = clientAnswer(requestId, DISMISS, responder, identity);
  if (answer === null) return isReplay(requestId, responder.id, DISMISS);
  const { entry } = answer;
  return forwardAnswer(
    entry,
    responder.id,
    DISMISS,
    stillEligibleFor(entry, responder),
    (host, eligible) =>
      host.dismiss({ requestId, ...entry.identity }, eligible),
  );
}

/**
 * A secret submission is the card's allow: only the owning local window may
 * send it, with the card's revision, and the secret reaches its consumer only
 * once the daemon accepted it.
 */
export async function resolveApprovalSecretInput(
  request: ApprovalSecretInputRequest,
  responder: ApprovalResponder,
): Promise<boolean> {
  if (responder.remote === true) return false;
  const entry = pendingMap.get(request.requestId);
  if (
    !entry ||
    !sameIdentity(entry.identity, request) ||
    entry.presentation.secretInput?.bindingId !== request.bindingId ||
    !secretConsumers.has(request.requestId) ||
    !ownersMayAnswer(entry, responder.owners) ||
    !cardReachedWindow(entry)
  ) {
    return false;
  }
  return forwardAnswer(
    entry,
    responder.id,
    { behavior: 'allow', scope: 'once' },
    stillEligibleFor(entry, responder),
    (host, eligible) =>
      host.secretInput(
        {
          requestId: request.requestId,
          bindingId: request.bindingId,
          ...entry.identity,
          secret: request.secret,
          policyRevision: request.policyRevision ?? null,
        },
        eligible,
      ),
  );
}

/**
 * Host release (CAN-3083 mode widening): the session key is the
 * authorization. `authorityRevision` is the authority revision the release
 * was decided under; the daemon refuses it once main reported a newer one.
 */
export async function resolveApprovalFromMain(
  requestId: string,
  sessionKey: string,
  decision: ApprovalPromptDecision,
  authorityRevision: number,
): Promise<boolean> {
  const entry = pendingMap.get(requestId);
  if (!entry || entry.sessionKey !== sessionKey) return false;
  if (
    decision.behavior === 'allow' &&
    entry.presentation.secretInput !== undefined
  ) {
    return false;
  }
  try {
    return await forwardAnswer(
      entry,
      'host',
      decision,
      () => getApprovalAuthorityRevision() === authorityRevision,
      (host, eligible) =>
        host.hostRelease(
          {
            requestId,
            sessionKey,
            decision: toProtocolDecision(decision),
            authorityRevision: hostAuthorityRevisionOf(authorityRevision),
          },
          eligible,
        ),
    );
  } catch {
    return false;
  }
}

// Policy revision sync. Main owns approval policy: when its authority
// revision moves, it re-runs every open request's policy check and sends the
// verdicts with `revise`, which also advances the daemon's revision so a card
// shown before the change cannot be allowed.

let syncedAuthorityRevision = getApprovalAuthorityRevision();

/**
 * Main's authority revision restarts at zero with the process, while a
 * surviving daemon keeps the newest one it was told. The value sent to the
 * broker is offset by this process's start time, so a restarted main always
 * reports revisions above its predecessor's and its releases are not fenced
 * out by them.
 */
const HOST_AUTHORITY_EPOCH = Date.now() * 1000;

function hostAuthorityRevisionOf(revision: number): number {
  return HOST_AUTHORITY_EPOCH + revision;
}
let syncing: Promise<void> | null = null;

async function verdictOf(
  entry: PendingEntry,
): Promise<CoreApprovalPendingVerdict> {
  let result: ApprovalRevalidation;
  try {
    result = await entry.revalidate();
  } catch {
    result = 'failed';
  }
  return { requestId: entry.requestId, result };
}

/** Revises every broker that holds an open request, with its own verdicts. */
async function reviseOnce(target: number): Promise<void> {
  const byHost = new Map<ApprovalPendingHost, PendingEntry[]>();
  for (const entry of pendingMap.values()) {
    const { host } = entry;
    if (!entry.opened || host === null || entry.abort.signal.aborted) continue;
    byHost.set(host, [...(byHost.get(host) ?? []), entry]);
  }
  await Promise.all(
    Array.from(byHost, async ([host, entries]) => {
      const verdicts = await Promise.all(entries.map(verdictOf));
      for (
        let offset = 0;
        offset < verdicts.length;
        offset += CORE_APPROVAL_PENDING_MAX_VERDICTS
      ) {
        await host.revise({
          verdicts: verdicts.slice(
            offset,
            offset + CORE_APPROVAL_PENDING_MAX_VERDICTS,
          ),
          authorityRevision: hostAuthorityRevisionOf(target),
        });
      }
    }),
  );
  syncedAuthorityRevision = Math.max(syncedAuthorityRevision, target);
}

/**
 * Resolves once the broker holds main's current approval authority revision,
 * with the revision it acknowledged.
 */
export function syncApprovalPolicyToDaemon(): Promise<number> {
  if (syncing) return syncing.then(() => syncApprovalPolicyToDaemon());
  const target = getApprovalAuthorityRevision();
  if (syncedAuthorityRevision >= target) {
    return Promise.resolve(syncedAuthorityRevision);
  }
  const run = reviseOnce(target).finally(() => {
    if (syncing === run) syncing = null;
  });
  syncing = run;
  return run.then(() => syncApprovalPolicyToDaemon());
}

onApprovalAuthorityRevision(() => {
  syncApprovalPolicyToDaemon().catch((error: unknown) => {
    // Never log the error itself: it can carry command text.
    logMainProcessWarn('approval_policy_sync_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  });
});

/** Tests only: forget every pending request and remembered answer. */
export function resetPendingApprovalsForTests(): void {
  for (const entry of pendingMap.values()) entry.abort.abort('test_reset');
  pendingMap.clear();
  secretConsumers.clear();
  settledAnswers.clear();
  syncing = null;
  syncedAuthorityRevision = getApprovalAuthorityRevision();
}
