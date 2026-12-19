'use client';

/**
 * Gmail on a custom Bot's Triggers tab (CAN-10507): the computer's Gmail
 * poller status (CAN-10506) as one line, with Check again and Connect Gmail
 * in Claude where the host can do them. One poller serves every Bot on a
 * computer, so the status is the computer's.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { GmailTriggerStatusReply } from '@canopy/protocol/bots/gmail-trigger-status';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import { BOT_TRIGGERS_COPY } from '../bots-copy';

const COPY = BOT_TRIGGERS_COPY.gmail;

/** What a host gives the Gmail tab. */
export interface BotGmailTrigger {
  /** The computer's poller status; `undefined` while read or unknown. */
  readonly status: GmailTriggerStatusReply | undefined;
  /** Check again (check now); absent where the host can't (the web). */
  readonly check?: BotGmailCheck;
  /** Opens claude.ai's connectors page; absent where the host can't. */
  readonly onConnect?: () => void;
}

export interface BotGmailCheck {
  readonly run: () => void;
  readonly busy: boolean;
  /**
   * The last Check again's result when it isn't the status itself:
   * `unchanged` when the poller had just checked (its cooldown), `failed`
   * when no status came back.
   */
  readonly note: 'unchanged' | 'failed' | null;
}

export interface BotGmailStatusHost {
  readonly read: () => Promise<GmailTriggerStatusReply>;
  readonly check: () => Promise<GmailTriggerStatusReply>;
}

function checkedAt(status: GmailTriggerStatusReply | undefined): string | null {
  return status?.state === 'checked' ? status.checkedAt : null;
}

/** Both are polls' outcomes and `reply`'s poll ran before `shown`'s. */
function isOlderPoll(
  reply: GmailTriggerStatusReply,
  shown: GmailTriggerStatusReply | undefined,
): boolean {
  const replied = checkedAt(reply);
  const current = checkedAt(shown);
  return (
    replied !== null &&
    current !== null &&
    Date.parse(replied) < Date.parse(current)
  );
}

/**
 * This computer's Gmail status: read on mount, when `revision` changes (the
 * Bot's Gmail settings), on focus, and by Check again. Mount it keyed by the
 * Bot. The newest request's answer wins, except that a poll's outcome never
 * replaces a later poll's: a read sent while Check again polls can't hide
 * the poll it ran. Answers after unmount are dropped. Check again's note
 * lasts until a read shows another poll or the Bot's Gmail changes.
 */
export function useBotGmailStatus(
  host: BotGmailStatusHost,
  revision: string,
): {
  readonly status: BotGmailTrigger['status'];
  readonly check: BotGmailCheck;
} {
  const [status, setStatus] = useState<GmailTriggerStatusReply | undefined>(
    undefined,
  );
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<BotGmailCheck['note']>(null);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);
  const mounted = useRef(true);
  const shown = useRef(status);
  shown.current = status;
  const { read, check } = host;

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setNote(null);
  }, [revision]);

  useEffect(() => {
    const request = ++latest.current;
    void read().then((reply) => {
      if (
        !mounted.current ||
        request !== latest.current ||
        isOlderPoll(reply, shown.current)
      )
        return;
      if (checkedAt(reply) !== checkedAt(shown.current)) setNote(null);
      setStatus(reply);
    });
  }, [read, revision, attempt]);

  useEffect(() => {
    const readAgain = (): void => setAttempt((current) => current + 1);
    window.addEventListener('focus', readAgain);
    return (): void => window.removeEventListener('focus', readAgain);
  }, []);

  const run = useCallback((): void => {
    if (busy) return;
    const before = checkedAt(shown.current);
    const request = ++latest.current;
    setBusy(true);
    setNote(null);
    void check().then((reply) => {
      if (!mounted.current) return;
      setBusy(false);
      if (reply.state === 'unavailable') {
        setNote('failed');
        return;
      }
      // A read sent since may have answered first: the poll still wins over
      // an earlier poll's outcome, never over the switches as they are now.
      const current = shown.current?.state;
      if (
        request === latest.current ||
        ((current === 'checked' || current === 'unchecked') &&
          !isOlderPoll(reply, shown.current))
      )
        setStatus(reply);
      const after = checkedAt(reply);
      setNote(after !== null && after === before ? 'unchanged' : null);
    });
  }, [busy, check]);

  return { status, check: { run, busy, note } };
}

/** The status as the tab shows it. */
export interface BotGmailStatusLine {
  readonly attention: boolean;
  readonly line: string;
  readonly details: readonly string[];
  /** Offer Connect Gmail in Claude. */
  readonly connect: boolean;
  /** A check now could change it. */
  readonly checkable: boolean;
}

/**
 * The one line for a status, or `null` when there is nothing to say
 * (unread, unavailable, or triggers off, where the tab isn't offered). Only
 * fixed copy and the check's relative time.
 */
export function gmailStatusLine(
  status: GmailTriggerStatusReply | undefined,
  now: number = Date.now(),
): BotGmailStatusLine | null {
  if (
    status === undefined ||
    status.state === 'unavailable' ||
    status.state === 'off'
  )
    return null;
  const fixed = (line: string): BotGmailStatusLine => ({
    attention: true,
    line,
    details: [],
    connect: false,
    checkable: false,
  });
  switch (status.state) {
    case 'needs_bot_modes':
      return fixed(COPY.needsBotModes);
    case 'usage_limit':
      return fixed(COPY.usageLimit);
    case 'unchecked':
      return { ...fixed(COPY.unchecked), attention: false, checkable: true };
    case 'checked':
      break;
  }
  const details: string[] = [];
  // "just now" for the first minute, never "0s ago".
  const ago =
    now - Date.parse(status.checkedAt) < 60_000
      ? COPY.justNow
      : formatRelativeTime(status.checkedAt, now);
  let line: string;
  let attention = true;
  let connect = false;
  let checkable = true;
  const { outcome } = status;
  switch (outcome.kind) {
    case 'ok':
      attention = status.stale;
      line = status.stale ? COPY.stale(ago) : COPY.checked(ago);
      if (outcome.caughtUp) details.push(COPY.caughtUp);
      break;
    case 'needs_bot_modes':
      return fixed(COPY.needsBotModes);
    case 'usage_limit':
      return fixed(COPY.usageLimit);
    case 'no_gmail_tool':
      line = COPY.noGmailTool;
      connect = true;
      break;
    case 'not_connected':
      switch (outcome.reason) {
        case 'gmail_not_linked':
          line = COPY.notLinked;
          connect = true;
          break;
        case 'own_sign_in':
          line = COPY.ownSignIn;
          break;
        case 'api_key':
          line = COPY.apiKey;
          break;
      }
      break;
    case 'error':
      line =
        outcome.reason === 'model_blocked'
          ? COPY.modelBlocked
          : outcome.reason === 'unreadable'
            ? COPY.unreadable
            : COPY.failed;
      checkable = true;
      break;
  }
  if (status.failing) details.push(COPY.failing);
  if (status.skipped) details.push(COPY.skipped);
  if (status.labelsOverLimit) details.push(COPY.labelsOverLimit);
  if (status.searchFailed) details.push(COPY.searchFailed);
  return { attention, line, details, connect, checkable };
}
