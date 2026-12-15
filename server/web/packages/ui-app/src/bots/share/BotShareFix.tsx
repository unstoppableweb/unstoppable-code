'use client';

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  BOT_SHARE_FIX_MAX_LINES,
  botShareFixableLines,
  type BotShareFixProposal,
  type BotShareFixResponse,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import { Button, Heading, Notice } from '@canopy/ui-shared/components';
import { SparkleIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SHARE_COPY } from '../bots-copy';
import type { BotShareProblem } from './bot-share-review';

/**
 * What a host offers for Fix (CAN-10030). Without one, the table has no
 * Fix: the host can't reach a helper model.
 */
export interface BotShareFixPort {
  /** Asks main to rewrite these lines; none only checks for a model. */
  readonly request: (lines: readonly number[]) => Promise<BotShareFixResponse>;
  /**
   * Saves the fixed lines against the revision main read, then reads the
   * share again: `changed` when the instructions moved, so nothing saved.
   */
  readonly apply: (
    revision: string,
    proposals: readonly BotShareFixProposal[],
  ) => Promise<'saved' | 'changed' | 'failed'>;
}

interface Pending {
  readonly revision: string;
  readonly proposals: readonly BotShareFixProposal[];
}

export interface BotShareFixState {
  /** Rows Fix may change: instruction lines rule F1 allows. */
  readonly fixable: ReadonlySet<number>;
  /** Why Fix is unavailable, or null. */
  readonly unavailable: string | null;
  readonly busy: boolean;
  readonly pending: Pending | null;
  readonly error: string | null;
  readonly fix: (lines: readonly number[]) => void;
  readonly apply: () => void;
  readonly discard: () => void;
}

/**
 * Fix's state for one open preview (rules F4 to F6): it checks for a model
 * once, sends only on a click, runs one fix at a time, and drops what it
 * holds when the share is read again or the preview closes.
 */
export function useBotShareFix(
  port: BotShareFixPort | undefined,
  document: SharedBotDocument,
  problems: readonly BotShareProblem[],
): BotShareFixState | null {
  const fixable = useMemo(() => {
    const lines = botShareFixableLines(document.instructions);
    return new Set(
      problems
        .filter(
          ({ finding }) =>
            finding.part === 'instructions' && lines.has(finding.line),
        )
        .map(({ finding }) => finding.line),
    );
  }, [document, problems]);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped on every send, read and close: a late fix reply is dropped.
  const generation = useRef(0);
  // An Apply's outcome shows unless the preview closed: its own refresh
  // reads the share again, which drops the proposals it applied.
  const mounted = useRef(true);
  const canFix = port !== undefined && fixable.size > 0;

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    generation.current += 1;
    setPending(null);
    setBusy(false);
  }, [document]);

  useEffect(() => {
    if (!canFix) return undefined;
    let live = true;
    void port.request([]).then(
      (reply): void => {
        if (!live) return;
        setUnavailable(
          !reply.ok &&
            (reply.reason === 'no_access' || reply.reason === 'policy_blocked')
            ? BOT_SHARE_COPY.fixErrors[reply.reason]
            : null,
        );
      },
      () => undefined,
    );
    return (): void => {
      live = false;
      generation.current += 1;
    };
  }, [canFix, port]);

  if (!canFix) return null;
  const fix = (lines: readonly number[]): void => {
    if (busy || unavailable !== null) return;
    generation.current += 1;
    const sent = generation.current;
    setBusy(true);
    setError(null);
    setPending(null);
    void port.request(lines.slice(0, BOT_SHARE_FIX_MAX_LINES)).then(
      (reply): void => {
        if (sent !== generation.current) return;
        setBusy(false);
        if (reply.ok) {
          setPending({ revision: reply.revision, proposals: reply.proposals });
        } else if (reply.reason !== 'cancelled') {
          setError(BOT_SHARE_COPY.fixErrors[reply.reason]);
          if (reply.reason === 'no_access' || reply.reason === 'policy_blocked')
            setUnavailable(BOT_SHARE_COPY.fixErrors[reply.reason]);
        }
      },
      () => {
        if (sent !== generation.current) return;
        setBusy(false);
        setError(BOT_SHARE_COPY.fixErrors.failed);
      },
    );
  };
  const apply = (): void => {
    if (pending === null || busy) return;
    generation.current += 1;
    setBusy(true);
    setError(null);
    void port
      .apply(
        pending.revision,
        pending.proposals.filter(({ after }) => after !== null),
      )
      .catch(() => 'failed' as const)
      .then((outcome) => {
        if (!mounted.current) return;
        setBusy(false);
        setPending(null);
        if (outcome === 'changed') setError(BOT_SHARE_COPY.fixChanged);
        else if (outcome === 'failed') setError(BOT_SHARE_COPY.fixSaveFailed);
      });
  };
  const discard = (): void => {
    if (busy) return;
    generation.current += 1;
    setPending(null);
    setBusy(false);
  };
  return { fixable, unavailable, busy, pending, error, fix, apply, discard };
}

/** A row's Fix button. */
export function BotShareFixButton({
  state,
  line,
}: {
  readonly state: BotShareFixState;
  readonly line: number;
}): JSX.Element | null {
  if (!state.fixable.has(line)) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      leadingIcon
      data-testid="bot-share-fix"
      data-line={line}
      disabled={
        state.busy || state.pending !== null || state.unavailable !== null
      }
      {...(state.unavailable === null ? {} : { title: state.unavailable })}
      onClick={(): void => state.fix([line])}
    >
      <SparkleIcon size="sm" aria-hidden />
      {BOT_SHARE_COPY.fix}
    </Button>
  );
}

/**
 * Under the table: Fix all, why Fix is unavailable, the last failure, and
 * the suggested fixes, before and after, which save only on Apply.
 */
export function BotShareFixFooter({
  state,
}: {
  readonly state: BotShareFixState;
}): JSX.Element {
  const { pending } = state;
  const fixed = pending?.proposals.filter(({ after }) => after !== null) ?? [];
  return (
    <div className="flex flex-col gap-2" data-testid="bot-share-fix-footer">
      {pending === null ? (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="compact"
            leadingIcon
            data-testid="bot-share-fix-all"
            loading={state.busy}
            disabled={state.unavailable !== null}
            onClick={(): void => state.fix([...state.fixable])}
          >
            <SparkleIcon size="sm" aria-hidden />
            {state.busy ? BOT_SHARE_COPY.fixing : BOT_SHARE_COPY.fixAll}
          </Button>
          {state.unavailable !== null && (
            <p
              className="text-xs fg-tertiary"
              data-testid="bot-share-fix-unavailable"
            >
              {state.unavailable}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2" data-testid="bot-share-fix-review">
          <Heading level={3} variant="label">
            {BOT_SHARE_COPY.fixReviewTitle}
          </Heading>
          {/* Bot content and what the model wrote: never recorded. */}
          <ul className={`flex flex-col gap-2 ${REPLAY_BLOCK_CLASS}`}>
            {pending.proposals.map((proposal) => (
              <li
                key={proposal.line}
                className="flex flex-col gap-0.5 text-s"
                data-testid="bot-share-fix-proposal"
                data-line={proposal.line}
                data-fixed={proposal.after !== null}
              >
                <span className="text-xs fg-tertiary">
                  {BOT_SHARE_COPY.problemLine(proposal.line)}
                </span>
                <span
                  className="fg-secondary line-through break-words"
                  data-testid="bot-share-fix-before"
                >
                  {proposal.before}
                </span>
                {proposal.after === null ? (
                  <span className="fg-tertiary">
                    {BOT_SHARE_COPY.fixCouldNot}
                  </span>
                ) : (
                  <span
                    className="break-words"
                    data-testid="bot-share-fix-after"
                  >
                    {proposal.after}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="primary"
              size="compact"
              data-testid="bot-share-fix-apply"
              loading={state.busy}
              disabled={fixed.length === 0}
              onClick={state.apply}
            >
              {BOT_SHARE_COPY.fixApply}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="compact"
              data-testid="bot-share-fix-discard"
              disabled={state.busy}
              onClick={state.discard}
            >
              {BOT_SHARE_COPY.fixDiscard}
            </Button>
          </div>
        </div>
      )}
      {state.error !== null && (
        <Notice
          intent="destructive"
          errorSource="bot-share-fix"
          data-testid="bot-share-fix-error"
        >
          {state.error}
        </Notice>
      )}
    </div>
  );
}
