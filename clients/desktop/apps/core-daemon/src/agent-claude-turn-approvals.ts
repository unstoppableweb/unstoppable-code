import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, relative, sep } from 'node:path';
import {
  APPROVAL_UNAVAILABLE_MESSAGE,
  APPROVAL_UNAVAILABLE_REASON,
} from '@canopy/core-runtime/node/agent/host-requests';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import {
  createApprovalCanonicalizer,
  type CanonicalApprovalCheck,
} from '@canopy/desktop-shared/node/approvals/canonicalize';
import type {
  ApprovalCheck,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type {
  ApprovalRequestDetails,
  ApprovalRuleTarget,
} from '@canopy/protocol/approvals';
import {
  CORE_APPROVAL_PENDING_TEXT_MAX,
  CoreApprovalRuleTargetSchema,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingPresentation,
} from '@canopy/protocol/canopy-core';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import type { DaemonApprovalRuleTiers } from './approvals';

/*
 * Chat-turn tool approvals on the daemon agent host (CAN-10760 R7a). A daemon
 * Claude turn's tool check is decided by the daemon, not main and not a
 * blanket deny:
 *
 * 1. The stored approval rules (read in process, with their status) and the
 *    safety denies are evaluated first. A deny rule or a safety deny denies; an
 *    explicit allow rule allows, except a file write, a file read or a
 *    command, which always asks (`mayAllowWithoutAsking`). Only a rule ever
 *    allows on its own: the chat's mode is evaluated as `ask`, so neither Auto
 *    nor Full Access allows a tool here.
 * 2. Anything else opens a `core.approval.pending` request with the turn as
 *    its owner (`chatTurn:<turnRunId>`) and a deadline. Any interface client
 *    holding `core.approval.pending.respond` for the chat may answer it.
 * 3. With no client attached the request is held: one that attaches later
 *    sees it and may answer it, and a disconnect never settles it.
 * 4. A request that expires, is cancelled or fails denies the tool, and the
 *    turn continues without it. The deadline runs from the tool use's first
 *    request and never restarts. Nothing ever falls back to the desktop, and
 *    nothing allows by default.
 * 5. An allow is checked once more before it counts: the wait can last
 *    minutes, so the rules are read and the paths resolved again. A deny rule
 *    saved meanwhile, a target that moved or a failed read denies.
 *
 * Fail closed: a rule tier that could not be read may hide a deny, so it
 * drops every allow; a failed read, an unknown settlement, a disposed
 * session, a thrown port or a file the approver could not see all deny.
 * Paths are resolved as main resolves them before anything is decided: a file
 * that is really outside the worktree, or cannot be resolved, is denied.
 */

/**
 * How long a tool use waits for its answers (D4), attached client or not.
 * `promptMs` on the approval port overrides it.
 */
export const DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS = 10 * 60_000;

export const DAEMON_CHAT_TURN_APPROVAL_EXPIRED =
  'Nobody answered the approval request in time, so the tool was not run. Continue without it, or ask the user in plain text.';

export const DAEMON_CHAT_TURN_APPROVAL_DENIED = 'The user denied this tool.';

export const DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED =
  'An approval rule denies this tool.';

export const DAEMON_CHAT_TURN_APPROVAL_SAFETY_DENIED =
  'This command is blocked by a safety rule.';

export const DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED =
  'The approval check failed, so the tool was not run.';

export const DAEMON_CHAT_TURN_APPROVAL_NOT_SAVED =
  'The answer asked to be remembered, but the rule could not be saved, so the tool was not run.';

export const DAEMON_CHAT_TURN_APPROVAL_TARGET_HIDDEN =
  'This file is outside the worktree or could not be resolved, so the approval request could not show which file it is. The tool was not run. Continue without it.';

export const DAEMON_CHAT_TURN_APPROVAL_TARGET_CHANGED =
  'What this tool would touch changed while its approval request was open, so the tool was not run. Try again to ask about it as it is now.';

/** Follows a deny that was to last, but could not be kept. */
export const DAEMON_CHAT_TURN_APPROVAL_DENY_ONCE =
  'The answer asked to be remembered, but it was not saved, so it applies to this call only.';

/** Where a pending request came from: always a chat turn here. */
export interface DaemonChatTurnApprovalOrigin {
  readonly kind: 'chatTurn';
  readonly turnRunId: string;
}

/** A turn whose tools are checked; its end withdraws its open requests. */
export interface DaemonApprovalTurn {
  readonly turnRunId: string;
  readonly signal: AbortSignal;
}

/** The owner key a chat turn's requests carry in the pending broker. */
export function chatTurnApprovalOwner(
  origin: DaemonChatTurnApprovalOrigin,
): string {
  return `chatTurn:${origin.turnRunId}`;
}

export interface DaemonChatTurnApprovalOutcome {
  readonly decision: 'allow' | 'deny';
  readonly message?: string;
  readonly stopTurn?: boolean;
  /**
   * Set only on a denial because no one answered (CAN-10779): the request
   * expired, or could not be raised or shown. Never on a person's or a rule's
   * deny, a cancelled call or a check that failed.
   */
  readonly reason?: typeof APPROVAL_UNAVAILABLE_REASON;
}

/** The request's time ran out. A client may have shown it, unlike `failed`. */
const EXPIRED: DaemonChatTurnApprovalOutcome = {
  decision: 'deny',
  message: DAEMON_CHAT_TURN_APPROVAL_EXPIRED,
  reason: APPROVAL_UNAVAILABLE_REASON,
};

export interface DaemonChatTurnApprovalDisplay {
  readonly signal?: AbortSignal;
  readonly onAwaitingUser?: () => void;
  readonly title: string;
  readonly description?: string;
  readonly details: ApprovalRequestDetails;
  readonly suggestedTarget?: ApprovalRuleTarget;
  readonly toolUseId?: string;
  readonly subagentId?: string;
}

export interface DaemonChatTurnApprovalSessionInput {
  readonly port: DaemonChatTurnApprovalPort;
  /**
   * The turn running now, read at each check: a plugin-capable session
   * outlives its turns. None denies.
   */
  readonly turn: () => DaemonApprovalTurn | undefined;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly workspaceRoot: string;
  /** Holds what this turn's answers granted beyond once, added in place. */
  readonly sessionRules: ApprovalRule[];
  /** A check the turn itself answers (AskUserQuestion on its own route). */
  readonly selfAnswered?: (check: ApprovalCheck) => boolean;
  /** Each tool use id while its request is open (deadline exemption). */
  readonly promptOpen?: (toolUseId: string, open: boolean) => void;
  readonly newId?: () => string;
  readonly now?: () => Date;
}

export interface DaemonChatTurnApprovalSession {
  check(
    check: ApprovalCheck,
    display: DaemonChatTurnApprovalDisplay,
  ): Promise<DaemonChatTurnApprovalOutcome>;
  setMode(mode: unknown): void;
  reevaluatePendingApprovals(): Promise<void>;
  invalidatePending(): void;
  fileWriteNarrowingInFlight(): boolean;
  dispose(): void;
}

/** The pending card's text, clamped to the protocol bound. */
function clamp(text: string): string {
  if (text.length <= CORE_APPROVAL_PENDING_TEXT_MAX) return text;
  let end = CORE_APPROVAL_PENDING_TEXT_MAX - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\u2026`;
}

/**
 * The card details without host filesystem paths, as main's prompt bridge
 * sends them (prompt-bridge.ts portableDetailsOf).
 */
export function portableChatTurnApprovalDetails(
  details: ApprovalRequestDetails,
): CoreApprovalPendingPresentation['details'] {
  switch (details.kind) {
    case 'command':
      return {
        kind: 'command',
        command: details.command,
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    case 'file-write':
      return {
        kind: 'file-write',
        ...(details.displayPath !== undefined && {
          displayPath: details.displayPath,
        }),
        ...(details.change !== undefined && { change: details.change }),
        ...(details.itemId !== undefined && { itemId: details.itemId }),
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    case 'tool':
      return {
        kind: 'tool',
        toolName: details.toolName,
        ...(details.displayPath !== undefined && {
          displayPath: details.displayPath,
        }),
        ...(details.inputSummary !== undefined && {
          inputSummary: details.inputSummary,
        }),
        ...(details.reason !== undefined && { reason: details.reason }),
        ...(details.presentation !== undefined && {
          presentation: details.presentation,
        }),
        ...(details.facts !== undefined && { facts: details.facts }),
      };
    case 'agent-secret-use':
      return {
        kind: 'agent-secret-use',
        tool: details.tool,
        ...(details.command !== undefined && { command: details.command }),
        secretNames: details.secretNames,
      };
    default:
      return details;
  }
}

/** The tools that read a file or folder the model names. */
const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Read',
  'NotebookRead',
  'Glob',
  'Grep',
]);

function isFileRead(check: ApprovalCheck): boolean {
  return check.kind === 'tool' && READ_TOOL_NAMES.has(check.toolName);
}

/**
 * Whether a rule evaluation may allow on the daemon without asking. The
 * daemon does not yet resolve the protected policy files or canonical
 * paths main uses (effective-approval-policy.ts), so a file write, a file
 * read or a command is never allowed by a rule here: it asks instead.
 */
function mayAllowWithoutAsking(check: ApprovalCheck): boolean {
  return (
    check.kind !== 'file-write' &&
    check.kind !== 'command' &&
    !isFileRead(check)
  );
}

/**
 * Whether a write's path names one file whoever reads it: absolute, with no
 * `~` or `..` segment, as `tool-checks.ts` requires of a read. The provider
 * may resolve a relative path against a folder it moved to or expand a `~`,
 * and a `..` after a link is another file than its text says. Main asks about
 * such a write instead, so this stays the daemon's own rule. Splitting on
 * both separators can only make it stricter.
 */
function isCertainWritePath(path: string): boolean {
  return (
    isAbsolute(path) &&
    !path
      .split(/[\\/]/)
      .some((segment) => segment === '..' || segment.startsWith('~'))
  );
}

/**
 * Whether the portable card names the file a check really touches. It never
 * carries a host path, so a file outside the worktree has none to show, and
 * its worktree name would mislead when a link leads out: nobody can approve
 * what the card hides.
 */
function cardShowsTarget(
  { check, workspaceRoot }: CanonicalApprovalCheck,
  details: ApprovalRequestDetails,
): boolean {
  let target: string | undefined;
  if (check.kind === 'file-write')
    target = isCertainWritePath(check.path) ? check.resolvedPath : undefined;
  else if (check.kind === 'tool' && isFileRead(check))
    target = check.resolvedReadPath;
  else return true;
  if (target === undefined || workspaceRoot === undefined) return false;
  const inside = relative(workspaceRoot, target);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return false;
  return (
    (details.kind === 'file-write' || details.kind === 'tool') &&
    details.displayPath !== undefined &&
    details.displayPath !== ''
  );
}

export type DaemonApprovalVerdict =
  | 'allow'
  | 'deny-rule'
  | 'deny-safety'
  | 'prompt';

/**
 * What the stored rules decide for a canonical check made with no app: the
 * one evaluator for daemon-run work, with no session, prompt or turn in it.
 * No mode ever allows here, so Auto and Full Access ask like Ask does.
 */
export function evaluateDaemonApproval(
  { check, workspaceRoot, pathCaseInsensitive }: CanonicalApprovalCheck,
  context: {
    readonly tiers: DaemonApprovalRuleTiers;
    readonly sessionRules: readonly ApprovalRule[];
  },
): DaemonApprovalVerdict {
  const { tiers } = context;
  // As main: a tier that could not be read may hide a deny, so no allow
  // from any tier counts and what is left asks.
  const usable = (rules: readonly ApprovalRule[]): ApprovalRule[] =>
    rules.filter((rule) => !tiers.unreadable || rule.behavior === 'deny');
  const evaluation = evaluateApproval(check, {
    // Only a rule or a person allows here (see the module comment).
    mode: 'ask',
    rules: {
      session: usable(context.sessionRules),
      project: usable(tiers.project),
      global: usable(tiers.global),
    },
    workspaceRoot,
    pathCaseInsensitive,
  });
  switch (evaluation.outcome) {
    case 'allow':
      return mayAllowWithoutAsking(check) ? 'allow' : 'prompt';
    case 'deny':
      return evaluation.safety === true ? 'deny-safety' : 'deny-rule';
    default:
      return 'prompt';
  }
}

/** A check as it was decided, for the look again before its tool runs. */
interface DecidedCheck {
  readonly check: ApprovalCheck;
  readonly canonical: CanonicalApprovalCheck;
  /** Whether a rule tier could not be read then. */
  readonly unreadable: boolean;
}

export function createDaemonChatTurnApprovalSession(
  input: DaemonChatTurnApprovalSessionInput,
): DaemonChatTurnApprovalSession {
  const { port } = input;
  const newId = input.newId ?? randomUUID;
  const promptMs = port.promptMs ?? DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS;
  // The daemon does not resolve main's protected files yet: every check they
  // could matter to asks (mayAllowWithoutAsking).
  const canonicalizer = createApprovalCanonicalizer(input.workspaceRoot, () =>
    Promise.resolve([]),
  );
  // Every open request, so a cancelled turn or a dispose withdraws them.
  const open = new Set<AbortController>();
  let disposed = false;
  // Moves on each withdrawal, so a check that was still reading the rules
  // then opens nothing after it.
  let withdrawals = 0;
  // Each tool use's one deadline: several requests in a row share it, so the
  // hook's own timeout covers them all.
  const deadlines = new Map<string, number>();
  // What each tool use was already allowed: one tool may need several checks
  // in a row, and an earlier one must still hold when the last is answered.
  const allowed = new Map<string, DecidedCheck[]>();
  let lastRunId: string | undefined;

  /** The running turn; what an earlier one was granted ended with it. */
  const currentTurn = (): DaemonApprovalTurn | undefined => {
    const turn = input.turn();
    if (turn && turn.turnRunId !== lastRunId) {
      lastRunId = turn.turnRunId;
      input.sessionRules.length = 0;
      deadlines.clear();
      allowed.clear();
    }
    return turn?.signal.aborted ? undefined : turn;
  };

  const remainingMs = (toolUseId: string | undefined): number => {
    if (toolUseId === undefined) return promptMs;
    const at = deadlines.get(toolUseId);
    if (at !== undefined) return Math.ceil(at - performance.now());
    deadlines.set(toolUseId, performance.now() + promptMs);
    return promptMs;
  };

  const withdrawAll = (): void => {
    withdrawals += 1;
    for (const controller of open) controller.abort();
    open.clear();
  };

  /**
   * Keeps an answer wider than once, an allow or a deny, before its tool may
   * run, as main does. It covers exactly the rule the card offered: an answer
   * that names no target, or another one, decides this call only. A `session`
   * answer lasts this turn. `once` when it covers this call only, `failed`
   * when a rule could not be saved.
   */
  async function remember(
    { behavior, scope, target }: CoreApprovalPendingDecision,
    suggested: ApprovalRuleTarget | undefined,
    offered: CoreApprovalPendingPresentation['suggestedTarget'],
  ): Promise<'kept' | 'once' | 'failed'> {
    if (
      scope === 'once' ||
      suggested === undefined ||
      offered === undefined ||
      !isDeepStrictEqual(target, offered)
    )
      return 'once';
    const rule: ApprovalRule = {
      id: newId(),
      behavior,
      target: suggested,
      createdAt: (input.now?.() ?? new Date()).toISOString(),
      origin: 'prompt',
    };
    if (scope === 'session') {
      input.sessionRules.push(rule);
      return 'kept';
    }
    try {
      await port.saveRule(scope, input.projectId, rule);
      return 'kept';
    } catch {
      return 'failed';
    }
  }

  const allowedFor = (
    toolUseId: string | undefined,
  ): readonly DecidedCheck[] =>
    toolUseId === undefined ? [] : (allowed.get(toolUseId) ?? []);

  const keepAllowed = (
    toolUseId: string | undefined,
    decided: DecidedCheck,
  ): void => {
    if (toolUseId !== undefined)
      allowed.set(toolUseId, [...allowedFor(toolUseId), decided]);
  };

  /**
   * Why an answered allow may not run after all, from the rules and paths as
   * they are now; undefined when nothing changed against it. Rules that were
   * unreadable before the request opened do not refuse the answer, since it was
   * given knowing no more; ones that became so may hide a new deny. Throws
   * when a read fails, which denies.
   */
  async function refusedNow(
    decided: readonly DecidedCheck[],
  ): Promise<string | undefined> {
    const [tiers, ...current] = await Promise.all([
      port.readRules(input.projectId),
      ...decided.map(({ check }) => canonicalizer.canonicalizeCheck(check)),
    ]);
    for (const [index, before] of decided.entries()) {
      const now = current[index];
      if (!now || !isDeepStrictEqual(now, before.canonical))
        return DAEMON_CHAT_TURN_APPROVAL_TARGET_CHANGED;
      const verdict = evaluateDaemonApproval(now, {
        tiers,
        sessionRules: input.sessionRules,
      });
      if (verdict === 'deny-rule') return DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED;
      if (verdict === 'deny-safety')
        return DAEMON_CHAT_TURN_APPROVAL_SAFETY_DENIED;
      if (tiers.unreadable && !before.unreadable)
        return DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED;
    }
    return undefined;
  }

  async function ask(
    turn: DaemonApprovalTurn,
    decided: DecidedCheck,
    display: DaemonChatTurnApprovalDisplay,
  ): Promise<DaemonChatTurnApprovalOutcome> {
    const { check } = decided;
    const toolUseId = display.toolUseId;
    const timeoutMs = remainingMs(toolUseId);
    if (timeoutMs <= 0) return EXPIRED;
    const controller = new AbortController();
    open.add(controller);
    const onAbort = (): void => controller.abort();
    const signals = [turn.signal, ...(display.signal ? [display.signal] : [])];
    for (const signal of signals) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) controller.abort();
    }
    // Offered only where a grant could hold: a check that always asks has none.
    const suggested = mayAllowWithoutAsking(check)
      ? display.suggestedTarget
      : undefined;
    const offered =
      suggested === undefined
        ? undefined
        : CoreApprovalRuleTargetSchema.safeParse(suggested).data;
    let promptOpen = toolUseId !== undefined;
    if (toolUseId !== undefined) input.promptOpen?.(toolUseId, true);
    const closePrompt = (): void => {
      if (promptOpen && toolUseId !== undefined)
        input.promptOpen?.(toolUseId, false);
      promptOpen = false;
    };
    try {
      display.onAwaitingUser?.();
      const settlement = await port.open(
        {
          requestId: newId(),
          sessionKey: chatTurnApprovalOwner({
            kind: 'chatTurn',
            turnRunId: turn.turnRunId,
          }),
          timeoutMs,
          delivery: 'wait',
          presentation: {
            surface: 'chat',
            provider: 'claude',
            title: clamp(display.title),
            ...(display.description !== undefined && {
              description: clamp(display.description),
            }),
            details: portableChatTurnApprovalDetails(display.details),
            ...(offered !== undefined && { suggestedTarget: offered }),
            ...(toolUseId !== undefined && { toolUseId }),
            ...(display.subagentId !== undefined && {
              subagentId: display.subagentId,
            }),
            projectId: input.projectId,
            worktreeId: input.worktreeId,
            chatId: input.chatId,
          },
        },
        controller.signal,
      );
      // Nobody is being waited on any more: the hook's deadline runs again.
      closePrompt();
      const answered =
        !controller.signal.aborted &&
        !disposed &&
        (settlement.state === 'allowed' || settlement.state === 'denied')
          ? settlement.decision
          : undefined;
      const kept = answered && (await remember(answered, suggested, offered));
      // Read after the save, so another request's answer counts here too.
      const refused =
        settlement.state === 'allowed' && kept !== 'failed'
          ? await refusedNow([...allowedFor(toolUseId), decided])
          : undefined;
      // A Stop during the save or the second look keeps a saved rule, never
      // the action.
      if (controller.signal.aborted || disposed)
        return {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        };
      switch (settlement.state) {
        case 'allowed':
          if (kept === 'failed')
            return {
              decision: 'deny',
              message: DAEMON_CHAT_TURN_APPROVAL_NOT_SAVED,
            };
          if (refused !== undefined)
            return { decision: 'deny', message: refused };
          keepAllowed(toolUseId, decided);
          return { decision: 'allow' };
        case 'denied':
          return {
            decision: 'deny',
            message: [
              settlement.decision?.message ??
                (settlement.by === 'policy'
                  ? DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED
                  : DAEMON_CHAT_TURN_APPROVAL_DENIED),
              ...(answered && answered.scope !== 'once' && kept !== 'kept'
                ? [DAEMON_CHAT_TURN_APPROVAL_DENY_ONCE]
                : []),
            ].join(' '),
            ...(settlement.decision?.stopTurn === true && { stopTurn: true }),
          };
        // Expiry denies and the turn continues without the tool (D4).
        case 'expired':
          return EXPIRED;
        // The broker fails a request only when it cannot raise it, or when no
        // client is there to show it to; an open one never fails later.
        case 'failed':
          return {
            decision: 'deny',
            message: APPROVAL_UNAVAILABLE_MESSAGE,
            reason: APPROVAL_UNAVAILABLE_REASON,
          };
        default:
          return {
            decision: 'deny',
            message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
          };
      }
    } finally {
      closePrompt();
      for (const signal of signals)
        signal.removeEventListener('abort', onAbort);
      open.delete(controller);
    }
  }

  return {
    async check(check, display) {
      if (input.selfAnswered?.(check) === true) return { decision: 'allow' };
      const turn = currentTurn();
      if (!turn || disposed || display.signal?.aborted === true)
        return {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        };
      const started = withdrawals;
      try {
        const [canonical, tiers] = await Promise.all([
          canonicalizer.canonicalizeCheck(check),
          port.readRules(input.projectId),
        ]);
        const verdict = evaluateDaemonApproval(canonical, {
          tiers,
          sessionRules: input.sessionRules,
        });
        // Ended or withdrawn while the rules were read: open nothing.
        if (
          withdrawals !== started ||
          turn.signal.aborted ||
          display.signal?.aborted
        )
          return {
            decision: 'deny',
            message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
          };
        const decided = { check, canonical, unreadable: tiers.unreadable };
        if (verdict === 'allow') {
          keepAllowed(display.toolUseId, decided);
          return { decision: 'allow' };
        }
        if (verdict === 'deny-rule')
          return {
            decision: 'deny',
            message: DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED,
          };
        if (verdict === 'deny-safety')
          return {
            decision: 'deny',
            message: DAEMON_CHAT_TURN_APPROVAL_SAFETY_DENIED,
          };
        if (!cardShowsTarget(canonical, display.details))
          return {
            decision: 'deny',
            message: DAEMON_CHAT_TURN_APPROVAL_TARGET_HIDDEN,
          };
        return await ask(turn, decided, display);
      } catch {
        return {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        };
      }
    },
    // The chat's mode never widens a daemon decision (module comment).
    setMode: () => undefined,
    reevaluatePendingApprovals: () => Promise.resolve(),
    invalidatePending: withdrawAll,
    fileWriteNarrowingInFlight: () => false,
    dispose: () => {
      disposed = true;
      withdrawAll();
    },
  };
}
