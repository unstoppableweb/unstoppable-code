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
  type CoreApprovalPendingPresentation,
  type CoreApprovalPendingVerdict,
} from '@canopy/protocol/canopy-core';
import type { ApprovalPendingHost } from '../canopy-runtime/daemon-approval-pending-route';
import { rendererContentsOf } from '../lib/renderer-surface';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { SendableBrowserWindow } from '../lib/window-send';
import { pairedTaskOpen } from '../remote-control/host/paired-chat-access';
import { sameApprovalRuleTarget } from './approval-decision-validation';
import {
  getApprovalAuthorityRevision,
  onApprovalAuthorityRevision,
} from './rule-revisions';

export interface PendingApprovalIdentity {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type PendingApprovalPresentation = Omit<
  ApprovalRequestEvent,
  'requestId' | 'policyRevision'
>;

export interface ApprovalResponder {
  readonly id: string;
  readonly owners: readonly object[];
  readonly remote?: boolean;
  readonly stillAuthorized?: () => boolean;
}

type OfferedTarget = CoreApprovalPendingPresentation['suggestedTarget'];

interface PendingEntry {
  readonly requestId: string;
  readonly sessionKey: string;
  readonly identity: PendingApprovalIdentity;
  readonly presentation: PendingApprovalPresentation;
  readonly getWindow: () => SendableBrowserWindow | null;
  readonly localWindowOnly: boolean;
  readonly revalidate: () => Promise<ApprovalRevalidation>;
  host: ApprovalPendingHost | null;
  readonly abort: AbortController;
  readonly openedByDaemon?: boolean;
  readonly offeredTarget?: OfferedTarget;
  opened: boolean;
  policyRevision: number | null;
  windowDelivered: boolean;
  readonly redeliver: (policyRevision: number) => boolean;
  answer: ApprovalPromptDecision | null;
  answering: Promise<unknown>;
}

const pendingMap = new Map<string, PendingEntry>();

const OPENED_BY_MAIN_MEMORY = 1024;
const openedByMain = new Set<string>();

export function isApprovalOpenedByMain(requestId: string): boolean {
  const entry = pendingMap.get(requestId);
  return entry !== undefined
    ? entry.openedByDaemon !== true
    : openedByMain.has(requestId);
}
const changeListeners = new Set<(identity: PendingApprovalIdentity) => void>();

const secretConsumers = new Map<string, (secret: string) => void>();

interface RememberedAnswer {
  readonly responderId: string;
  readonly behavior: ApprovalPromptDecision['behavior'];
  readonly scope: ApprovalPromptDecision['scope'];
  readonly stopTurn: boolean;
  readonly botAlwaysAllow: ApprovalPromptDecision['botAlwaysAllow'];
}

const SETTLED_ANSWER_MEMORY = 256;
const settledAnswers = new Map<string, RememberedAnswer>();

function notify(identity: PendingApprovalIdentity): void {
  queueMicrotask(() => {
    for (const listener of Array.from(changeListeners)) {
      try {
        listener(identity);
      } catch {}
    }
  });
}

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
  openedByDaemon?: boolean;
  offeredTarget?: OfferedTarget;
}): void {
  const { projectId, worktreeId, chatId } = entry.presentation;
  if (entry.openedByDaemon !== true) {
    openedByMain.add(entry.requestId);
    if (openedByMain.size > OPENED_BY_MAIN_MEMORY) {
      const oldest = openedByMain.values().next();
      if (!oldest.done) openedByMain.delete(oldest.value);
    }
  }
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

export function bindPendingApprovalHost(
  requestId: string,
  host: ApprovalPendingHost,
): void {
  const entry = pendingMap.get(requestId);
  if (entry && entry.host === null) entry.host = host;
}

export function markApprovalOpened(requestId: string): void {
  const entry = pendingMap.get(requestId);
  if (entry) entry.opened = true;
}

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

function cardReachedWindow(entry: PendingEntry): boolean {
  if (entry.windowDelivered) return true;
  if (entry.policyRevision !== null) {
    entry.windowDelivered = entry.redeliver(entry.policyRevision);
  }
  return false;
}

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

export function markApprovalSettled(requestId: string): void {
  const entry = pendingMap.get(requestId);
  pendingMap.delete(requestId);
  secretConsumers.delete(requestId);
  if (entry) notify(entry.identity);
}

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

export function cancelApproval(requestId: string, reason: string): boolean {
  const entry = pendingMap.get(requestId);
  if (!entry) return false;
  secretConsumers.delete(requestId);
  entry.abort.abort(reason);
  return true;
}

export function rejectAllApprovalsForSession(
  sessionKey: string,
  reason = 'session_destroyed',
): void {
  for (const entry of Array.from(pendingMap.values())) {
    if (entry.sessionKey === sessionKey) entry.abort.abort(reason);
  }
}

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

export function callApprovalSecretConsumer(
  requestId: string,
  secret: string,
): void {
  const consume = secretConsumers.get(requestId);
  if (!consume) return;
  secretConsumers.delete(requestId);
  consume(secret);
}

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

export interface DaemonApprovalAnswer {
  readonly shownWhenAsked: ReadonlySet<string>;
  readonly revisions: ReadonlyMap<string, number>;
}

export function approvalsShownFromDaemon(): ReadonlySet<string> {
  const shown = new Set<string>();
  for (const { requestId, host, policyRevision } of pendingMap.values())
    if (host?.kind === 'daemon' && policyRevision !== null)
      shown.add(requestId);
  return shown;
}

export function pendingApprovalRequests(
  owners: readonly object[],
  daemon: DaemonApprovalAnswer | null = null,
): ApprovalRequestEvent[] {
  const result: ApprovalRequestEvent[] = [];
  for (const entry of pendingMap.values()) {
    const held = daemon?.revisions.get(entry.requestId);
    if (
      entry.abort.signal.aborted ||
      entry.policyRevision === null ||
      (held === undefined &&
        daemon?.shownWhenAsked.has(entry.requestId) === true) ||
      !ownersMayAnswer(entry, owners)
    ) {
      continue;
    }
    result.push({
      ...entry.presentation,
      requestId: entry.requestId,
      policyRevision: Math.max(entry.policyRevision, held ?? 0),
    });
  }
  return result;
}

function remoteDecision(
  entry: PendingEntry,
  decision: ApprovalPromptDecision,
): ApprovalPromptDecision | null {
  if (decision.scope === 'project' || decision.scope === 'global') return null;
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

function protocolTargetOf(
  target: ApprovalRuleTarget | undefined,
): CoreApprovalPendingDecision['target'] {
  if (target === undefined) return undefined;
  const parsed = CoreApprovalRuleTargetSchema.safeParse(target);
  return parsed.success ? parsed.data : undefined;
}

export function toProtocolDecision(
  decision: ApprovalPromptDecision,
): CoreApprovalPendingDecision {
  const target = protocolTargetOf(decision.target);
  return {
    behavior: decision.behavior,
    scope: decision.scope,
    ...(target !== undefined ? { target } : {}),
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

function desktopTargetOf(
  target: OfferedTarget,
): ApprovalRuleTarget | undefined {
  switch (target?.kind) {
    case 'command':
      return { kind: 'command', pattern: target.pattern };
    case 'mcp':
      return {
        kind: 'mcp',
        server: target.server,
        ...(target.tool !== undefined ? { tool: target.tool } : {}),
      };
    case 'network':
      return { kind: 'network', host: target.host };
    case 'tool':
      return { kind: 'tool', toolName: target.toolName };
    case 'browser-upload':
      return target.location === undefined
        ? { kind: 'browser-upload', origin: target.origin }
        : undefined;
    default:
      return undefined;
  }
}

export const cardTargetOf = (
  offered: OfferedTarget,
): ApprovalRuleTarget | undefined =>
  offered?.kind === 'file-write'
    ? { kind: 'file-write', path: offered.relativePattern }
    : desktopTargetOf(offered);

export function fromProtocolDecision(
  decision: CoreApprovalPendingDecision,
): ApprovalPromptDecision {
  const desktopTarget = desktopTargetOf(decision.target);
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
    stopTurn: decision.stopTurn === true,
    botAlwaysAllow: decision.botAlwaysAllow,
  });
  while (settledAnswers.size > SETTLED_ANSWER_MEMORY) {
    const oldest = settledAnswers.keys().next();
    if (oldest.done) break;
    settledAnswers.delete(oldest.value);
  }
}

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
    (answer.stopTurn || decision.stopTurn !== true) &&
    answer.botAlwaysAllow === decision.botAlwaysAllow
  );
}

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
      settled = (await send(host, eligible)).settled;
    } catch {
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

async function acknowledgedRevision(): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const synced = await syncApprovalPolicyToDaemon();
    if (getApprovalAuthorityRevision() === synced) return synced;
  }
  return null;
}

const answersOffer = (
  { offeredTarget, presentation }: PendingEntry,
  { target }: ApprovalPromptDecision,
): boolean =>
  offeredTarget !== undefined &&
  presentation.suggestedTarget !== undefined &&
  target !== undefined &&
  sameApprovalRuleTarget(target, presentation.suggestedTarget);

function clientAnswer(
  requestId: string,
  decision: ApprovalPromptDecision,
  responder: ApprovalResponder,
  identity: PendingApprovalIdentity,
): { entry: PendingEntry; decision: ApprovalPromptDecision } | null {
  const entry = pendingMap.get(requestId);
  if (!entry) return null;
  if (responder.remote === true && !pairedTaskOpen(entry.identity)) return null;
  if (!sameIdentity(entry.identity, identity)) return null;
  if (
    decision.behavior === 'allow' &&
    entry.presentation.secretInput !== undefined
  ) {
    return null;
  }
  if (!ownersMayAnswer(entry, responder.owners)) return null;
  if (
    decision.botAlwaysAllow !== undefined &&
    entry.presentation.offersBotAlwaysAllow !== true
  ) {
    return null;
  }
  const settled =
    responder.remote === true ? remoteDecision(entry, decision) : decision;
  if (settled === null) return null;
  if (
    entry.openedByDaemon === true &&
    settled.scope !== 'once' &&
    (responder.remote === true || !answersOffer(entry, settled))
  )
    return null;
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
          decision: {
            ...toProtocolDecision(answer.decision),
            ...(answer.decision.scope !== 'once' &&
              entry.offeredTarget && { target: entry.offeredTarget }),
          },
          policyRevision: policyRevision ?? null,
          _meta: { idempotencyKey: `ipc:${requestId}:${randomUUID()}` },
        },
        eligible,
      ),
  );
}

const DISMISS: ApprovalPromptDecision = { behavior: 'deny', scope: 'once' };

export async function dismissApproval(
  requestId: string,
  responder: ApprovalResponder,
  identity: PendingApprovalIdentity,
): Promise<boolean> {
  if (pendingMap.get(requestId)?.openedByDaemon === true) return false;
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

let syncedAuthorityRevision = getApprovalAuthorityRevision();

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
    logMainProcessWarn('approval_policy_sync_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  });
});

export function resetPendingApprovalsForTests(): void {
  for (const entry of pendingMap.values()) entry.abort.abort('test_reset');
  pendingMap.clear();
  openedByMain.clear();
  secretConsumers.clear();
  settledAnswers.clear();
  syncing = null;
  syncedAuthorityRevision = getApprovalAuthorityRevision();
}
