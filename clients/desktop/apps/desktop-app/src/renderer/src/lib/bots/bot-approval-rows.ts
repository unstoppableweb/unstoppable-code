/**
 * Bot modes S7b (CAN-10159): a window's "Waiting for you" rows for each open
 * Bot chat. One controller per chat reads the rows from main, applies every
 * reply through `mergeBotApprovalViews` (U3) and sends the person's answers;
 * the rows draw on their tool call or in the chat's end strip.
 *
 * - The store decides the state (U5): no clock here says a row expired. A
 *   timer reads the rows again one second after the earliest deadline.
 * - Rows are read again when main says the chat's rows changed (U2), when a
 *   Bot or a preference changes, when the workspace context or account
 *   changes, and on window focus (U6).
 * - One answer per row at a time (U8): a synchronous set, so a second click
 *   before React re-renders sends nothing.
 */
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import {
  mergeBotApprovalViews,
  NO_BOT_APPROVAL_VIEWS,
  type BotApprovalChat,
  type BotApprovalRowView,
  type BotApprovalsAnswerResponse,
  type BotApprovalViews,
} from '@canopy/desktop-shared/lib/bot-approvals';
import type { BotModeNudgeOutcomes } from '@canopy/protocol/bots/bot-mode-nudge';
import {
  BOT_APPROVAL_LINE_IDLE,
  type BotApprovalLineChoice,
  type BotApprovalLineLocal,
} from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/** One chat's rows in this window. */
export interface BotApprovalChatRows {
  readonly views: BotApprovalViews;
  /** The newest list failed: the last rows stay, their answers wait (U3). */
  readonly listFailed: boolean;
  readonly local: Readonly<Record<string, BotApprovalLineLocal>>;
  /** Rows answered in this window; the end strip keeps them until the chat closes. */
  readonly answeredHere: ReadonlySet<string>;
  /** The first loaded tool call each approval id sits on (U10). */
  readonly anchors: ReadonlyMap<string, string>;
  /** S10: the newest applied list's streak outcomes; `null` before one. */
  readonly nudge: BotModeNudgeOutcomes | null;
  /** S10 R8: this chat's streak card switched the Bot to Autopilot. */
  readonly nudgeSwitched: boolean;
}

interface BotApprovalRowsStore {
  readonly chats: Readonly<Record<string, BotApprovalChatRows>>;
}

const EMPTY_CHAT: BotApprovalChatRows = Object.freeze({
  views: NO_BOT_APPROVAL_VIEWS,
  listFailed: false,
  local: Object.freeze({}),
  answeredHere: new Set<string>(),
  anchors: new Map<string, string>(),
  nudge: null,
  nudgeSwitched: false,
});

export const useBotApprovalRowsStore = create<BotApprovalRowsStore>(() => ({
  chats: {},
}));

interface Controller {
  readonly chat: BotApprovalChat;
  users: number;
  seq: number;
  readonly sending: Set<string>;
  /** Rows whose lost reply is being checked: the list seq that decides it. */
  readonly checking: Map<string, number>;
  timer: ReturnType<typeof setTimeout> | null;
  /** Failed lists in a row; sets the retry delay (U5: a deadline read that fails is tried again). */
  failures: number;
}

const controllers = new Map<string, Controller>();
const MAX_TIMER_MS = 2 ** 31 - 1;
const DEADLINE_MARGIN_MS = 1_000;
const LIST_RETRY_MIN_MS = 2_000;
const LIST_RETRY_MAX_MS = 60_000;

function update(
  chatId: string,
  change: (rows: BotApprovalChatRows) => BotApprovalChatRows,
): void {
  useBotApprovalRowsStore.setState((state) => {
    const current = state.chats[chatId];
    if (current === undefined) return state;
    const next = change(current);
    return next === current
      ? state
      : { chats: { ...state.chats, [chatId]: next } };
  });
}

function setLocal(
  chatId: string,
  approvalId: string,
  change: (local: BotApprovalLineLocal) => BotApprovalLineLocal,
): void {
  update(chatId, (rows) => ({
    ...rows,
    local: {
      ...rows.local,
      [approvalId]: change(rows.local[approvalId] ?? BOT_APPROVAL_LINE_IDLE),
    },
  }));
}

function armDeadline(chatId: string, controller: Controller): void {
  if (controller.timer !== null) clearTimeout(controller.timer);
  controller.timer = null;
  const rows = useBotApprovalRowsStore.getState().chats[chatId]?.views.rows;
  let earliest = Number.POSITIVE_INFINITY;
  for (const row of rows ?? []) {
    const deadline =
      row.state === 'pending'
        ? row.expiresAt
        : row.state === 'approved'
          ? row.grantExpiresAt
          : null;
    const at = deadline === null ? Number.NaN : Date.parse(deadline);
    if (Number.isFinite(at) && at < earliest) earliest = at;
  }
  if (!Number.isFinite(earliest)) return;
  // The store expires a row at its deadline (`<=`); the margin keeps a read
  // that lands just before it from arming the same timer again at once.
  const delay = Math.min(
    MAX_TIMER_MS,
    Math.max(earliest - Date.now(), 0) + DEADLINE_MARGIN_MS,
  );
  controller.timer = setTimeout(() => {
    controller.timer = null;
    relistBotApprovals(chatId);
  }, delay);
}

/** Applies a successful list reply, then settles lost-reply checks it decides. */
function applyList(
  chatId: string,
  controller: Controller,
  seq: number,
  rows: readonly BotApprovalRowView[],
  nudge: BotModeNudgeOutcomes | null,
): void {
  update(chatId, (current) => {
    const views = mergeBotApprovalViews(current.views, {
      kind: 'list',
      seq,
      rows,
    });
    if (views === current.views) return current;
    const local: Record<string, BotApprovalLineLocal> = {};
    for (const [approvalId, value] of Object.entries(current.local)) {
      let problem = value.problem;
      const checkedBy = controller.checking.get(approvalId);
      if (problem === 'unavailable') problem = null;
      if (checkedBy !== undefined && views.listSeq >= checkedBy) {
        controller.checking.delete(approvalId);
        const row = views.rows.find((view) => view.approvalId === approvalId);
        problem = row?.state === 'pending' ? 'try-again' : null;
      }
      local[approvalId] =
        problem === value.problem ? value : { ...value, problem };
    }
    return { ...current, views, listFailed: false, local, nudge };
  });
  controller.failures = 0;
  armDeadline(chatId, controller);
}

/** Reads the chat's rows again; a reply older than the newest applied is dropped. */
export function relistBotApprovals(chatId: string): void {
  const controller = controllers.get(chatId);
  if (controller === undefined) return;
  controller.seq += 1;
  const seq = controller.seq;
  const failed = (): void => {
    if (controllers.get(chatId) !== controller) return;
    update(chatId, (current) =>
      seq > current.views.listSeq && !current.listFailed
        ? { ...current, listFailed: true }
        : current,
    );
    // A failed read would otherwise leave rows stale (or "Checking…") until
    // focus or another write: read again with a bounded backoff.
    if (controller.timer !== null) clearTimeout(controller.timer);
    const delay = Math.min(
      LIST_RETRY_MAX_MS,
      LIST_RETRY_MIN_MS * 2 ** Math.min(controller.failures, 5),
    );
    controller.failures += 1;
    controller.timer = setTimeout(() => {
      controller.timer = null;
      relistBotApprovals(chatId);
    }, delay);
  };
  void window.api.botApprovals
    .list(controller.chat)
    .then((reply) => {
      if (controllers.get(chatId) !== controller) return;
      if (reply.kind === 'ok')
        applyList(chatId, controller, seq, reply.rows, reply.nudge);
      else failed();
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
      failed();
    });
}

function settleAnswer(
  chatId: string,
  controller: Controller,
  approvalId: string,
  reply: BotApprovalsAnswerResponse,
): void {
  if ('row' in reply) {
    const row = reply.row;
    update(chatId, (current) => {
      const views = mergeBotApprovalViews(current.views, { kind: 'row', row });
      return views === current.views ? current : { ...current, views };
    });
  }
  setLocal(chatId, approvalId, (local) => {
    const sending = null;
    switch (reply.kind) {
      case 'ok':
      case 'changed':
      case 'already_answered':
        return { ...local, sending, problem: null };
      case 'expired':
        return { ...local, sending, problem: 'expired-before-answer' };
      case 'not_eligible':
        return { ...local, sending, problem: null, alwaysAllowRefused: true };
      case 'outcome_unknown':
        return { ...local, sending, problem: 'checking' };
      case 'not_found':
      case 'unavailable':
        return { ...local, sending, problem: 'unavailable' };
    }
  });
  if (reply.kind === 'outcome_unknown') {
    // Main told every window anyway (U2); this read decides what to say.
    controller.checking.set(approvalId, controller.seq + 1);
    relistBotApprovals(chatId);
  } else if (reply.kind === 'not_found' || reply.kind === 'unavailable') {
    relistBotApprovals(chatId);
  } else {
    armDeadline(chatId, controller);
  }
}

/**
 * Sends the person's answer for one row with the revision they saw. A second
 * answer for the row while one is on its way sends nothing (U8).
 */
export function answerBotApproval(
  chatId: string,
  approvalId: string,
  choice: BotApprovalLineChoice,
): void {
  const controller = controllers.get(chatId);
  const rows = useBotApprovalRowsStore.getState().chats[chatId];
  const view = rows?.views.rows.find((row) => row.approvalId === approvalId);
  if (
    controller === undefined ||
    rows === undefined ||
    view === undefined ||
    view.state !== 'pending' ||
    controller.sending.has(approvalId)
  )
    return;
  controller.sending.add(approvalId);
  controller.checking.delete(approvalId);
  update(chatId, (current) => ({
    ...current,
    answeredHere: new Set(current.answeredHere).add(approvalId),
  }));
  setLocal(chatId, approvalId, (local) => ({
    ...local,
    sending: choice,
    problem: null,
  }));
  void window.api.botApprovals
    .answer({
      chat: controller.chat,
      approvalId,
      expectedRevision: view.revision,
      decision: choice === 'decline' ? 'declined' : 'approved',
      ...(choice === 'always-allow' ? { alwaysAllow: true } : {}),
    })
    .catch((error: unknown): BotApprovalsAnswerResponse => {
      reportClientAppError(error);
      return { kind: 'unavailable' };
    })
    .then((reply) => {
      if (controllers.get(chatId) !== controller) return;
      settleAnswer(chatId, controller, approvalId, reply);
    })
    .finally(() => {
      controller.sending.delete(approvalId);
    });
}

/** S10 R8: the chat's streak card saved Autopilot; its line shows until the chat closes. */
export function markBotModeNudgeSwitched(chatId: string): void {
  update(chatId, (current) =>
    current.nudgeSwitched ? current : { ...current, nudgeSwitched: true },
  );
}

/** Records the tool calls the chat's rows sit on (U10). */
export function setBotApprovalAnchors(
  chatId: string,
  anchors: ReadonlyMap<string, string>,
): void {
  update(chatId, (current) => {
    if (
      current.anchors.size === anchors.size &&
      Array.from(anchors).every(
        ([approvalId, toolUseId]) =>
          current.anchors.get(approvalId) === toolUseId,
      )
    )
      return current;
    return { ...current, anchors };
  });
}

function startController(chat: BotApprovalChat): () => void {
  const chatId = chat.chatId;
  let controller = controllers.get(chatId);
  if (controller === undefined) {
    controller = {
      chat,
      users: 0,
      seq: 0,
      sending: new Set(),
      checking: new Map(),
      timer: null,
      failures: 0,
    };
    controllers.set(chatId, controller);
    useBotApprovalRowsStore.setState((state) => ({
      chats: { ...state.chats, [chatId]: EMPTY_CHAT },
    }));
  }
  const owned = controller;
  owned.users += 1;
  relistBotApprovals(chatId);
  const relist = (): void => relistBotApprovals(chatId);
  const stopChanged = window.api.botApprovals.onChanged((changed) => {
    if (
      changed.chatId === chat.chatId &&
      changed.projectId === chat.projectId &&
      changed.worktreeId === chat.worktreeId
    )
      relist();
  });
  const stopBots = window.api.bots?.onChanged(relist);
  const stopPreferences = window.api.onPreferencesChanged(relist);
  window.addEventListener('focus', relist);
  return (): void => {
    stopChanged();
    stopBots?.();
    stopPreferences();
    window.removeEventListener('focus', relist);
    owned.users -= 1;
    if (owned.users > 0 || controllers.get(chatId) !== owned) return;
    if (owned.timer !== null) clearTimeout(owned.timer);
    controllers.delete(chatId);
    useBotApprovalRowsStore.setState((state) => ({
      chats: Object.fromEntries(
        Object.entries(state.chats).filter(([id]) => id !== chatId),
      ),
    }));
  };
}

/**
 * Keeps one chat's rows read while it is shown. `contextKey` names the
 * workspace context and account: a change reads the rows again (U6).
 */
export function useBotApprovalRowsController(
  chat: BotApprovalChat | null,
  contextKey: string,
): void {
  const projectId = chat?.projectId;
  const worktreeId = chat?.worktreeId;
  const chatId = chat?.chatId;
  useEffect(() => {
    if (
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
    )
      return undefined;
    return startController({ projectId, worktreeId, chatId });
  }, [projectId, worktreeId, chatId]);
  // The controller reads on start; read again only when the context changes.
  const readFor = useRef(contextKey);
  useEffect(() => {
    if (readFor.current === contextKey) return;
    readFor.current = contextKey;
    if (chatId !== undefined) relistBotApprovals(chatId);
  }, [chatId, contextKey]);
}

/** One chat's rows, or the empty state while none are read. */
export function useBotApprovalChatRows(
  chatId: string | undefined,
): BotApprovalChatRows {
  return useBotApprovalRowsStore((state) =>
    chatId === undefined ? EMPTY_CHAT : (state.chats[chatId] ?? EMPTY_CHAT),
  );
}

/**
 * The row a tool call draws in its place (U10): the chat's row for
 * `approvalId` when this call is the first loaded one for it; null before
 * the rows are read and for any other call.
 */
export function useBotApprovalAnchoredRow(
  chatId: string | undefined,
  approvalId: string | null,
  toolUseId: string | undefined,
): BotApprovalRowView | null {
  return useBotApprovalRowsStore((state) => {
    if (chatId === undefined || approvalId === null || toolUseId === undefined)
      return null;
    const rows = state.chats[chatId];
    if (rows === undefined || rows.anchors.get(approvalId) !== toolUseId)
      return null;
    return rows.views.rows.find((row) => row.approvalId === approvalId) ?? null;
  });
}
