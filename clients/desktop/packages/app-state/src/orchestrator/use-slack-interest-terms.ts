'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SlackInterestTermRemoveOutcome,
  SlackInterestTermsClient,
} from '@canopy/app-core';
import type {
  SlackInterestAgent,
  SlackInterestListedTerm,
} from '@canopy/protocol/remote-control/slack-interest-terms';
import { useOptionalCanopyClient } from '../CanopyClientProvider';

/**
 * An agent's Slack tab (CAN-9847), as the settings dialog shows it.
 * `hidden`: no tab, because the host doesn't serve the terms or Slack isn't
 * enabled on the computer (and while the first read runs, so the tab never
 * appears only to vanish). `notListening`: Slack is offered on the computer
 * but it isn't listening, so the tab shows how to connect and no terms.
 * `failed`: the read failed; Try again re-reads. `unreadable`: the
 * computer's block list can't be read.
 */
export type SlackInterestTermsView =
  | { readonly status: 'hidden' }
  | { readonly status: 'notListening' }
  | { readonly status: 'failed' }
  | { readonly status: 'unreadable' }
  | {
      readonly status: 'terms';
      readonly terms: readonly SlackInterestListedTerm[];
    };

/** Why the latest removal didn't happen. */
export type SlackInterestTermRemoveFailure = Extract<
  SlackInterestTermRemoveOutcome,
  'refused' | 'failed' | 'unsupported'
>;

export interface SlackInterestTermsControls {
  readonly view: SlackInterestTermsView;
  /** A read is running (the first one, or Try again). */
  readonly loading: boolean;
  /** The text of the term being removed, if any. */
  readonly removing: string | null;
  readonly removeFailure: SlackInterestTermRemoveFailure | null;
  readonly remove: (text: string) => void;
  readonly retry: () => void;
}

function agentKey(agent: SlackInterestAgent | undefined): string | null {
  if (agent === undefined) return null;
  return agent.kind === 'bot' ? `bot:${agent.botId}` : 'orchestrator';
}

/**
 * The terms an agent contributes to the Slack interest profile of the
 * computer it runs on, through `CanopyClient.slackInterestTerms`, and the
 * removal of one. A removed term leaves the list at once. Without the
 * `slackInterestTerms` capability, the member, or an agent, the view stays
 * hidden and nothing is called.
 */
export function useSlackInterestTerms(
  agent: SlackInterestAgent | undefined,
): SlackInterestTermsControls {
  const client = useOptionalCanopyClient();
  const terms: SlackInterestTermsClient | undefined =
    client?.capabilities.slackInterestTerms === true
      ? client.slackInterestTerms
      : undefined;
  const key = agentKey(agent);
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const [view, setView] = useState<SlackInterestTermsView>({
    status: 'hidden',
  });
  const [loading, setLoading] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeFailure, setRemoveFailure] =
    useState<SlackInterestTermRemoveFailure | null>(null);
  /** Only the latest read publishes. */
  const generation = useRef(0);
  /** Moves on when the agent changes or the hook unmounts. */
  const agentGeneration = useRef(0);

  const read = useCallback((): void => {
    const current = agentRef.current;
    const reading = ++generation.current;
    if (terms === undefined || current === undefined || !terms.supports()) {
      setView({ status: 'hidden' });
      setLoading(false);
      return;
    }
    setLoading(true);
    void terms.list(current).then((result) => {
      if (reading !== generation.current) return;
      setLoading(false);
      switch (result.kind) {
        case 'terms':
          setView({ status: 'terms', terms: result.terms });
          return;
        case 'unreadable':
          setView({ status: 'unreadable' });
          return;
        case 'failed':
          setView({ status: 'failed' });
          return;
        case 'off':
          setView(
            result.offered ? { status: 'notListening' } : { status: 'hidden' },
          );
          return;
        default:
          setView({ status: 'hidden' });
      }
    });
  }, [terms]);

  useEffect(() => {
    setView({ status: 'hidden' });
    setRemoving(null);
    setRemoveFailure(null);
    read();
    return (): void => {
      generation.current += 1;
      agentGeneration.current += 1;
    };
  }, [read, key]);

  const remove = useCallback(
    (text: string): void => {
      const current = agentRef.current;
      if (terms === undefined || current === undefined) return;
      const at = agentGeneration.current;
      setRemoving(text);
      setRemoveFailure(null);
      void terms.remove(current, text).then((outcome) => {
        // Another agent's tab (or none) is showing now: nothing to update.
        if (at !== agentGeneration.current) return;
        setRemoving(null);
        switch (outcome) {
          case 'removed':
            // Hidden at once; the read after it catches any other change.
            setView((shown) =>
              shown.status === 'terms'
                ? {
                    status: 'terms',
                    terms: shown.terms.filter((term) => term.text !== text),
                  }
                : shown,
            );
            read();
            return;
          case 'notFound':
          case 'off':
            read();
            return;
          default:
            setRemoveFailure(outcome);
        }
      });
    },
    [terms, read],
  );

  return { view, loading, removing, removeFailure, remove, retry: read };
}
