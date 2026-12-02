'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import type {
  RepoRulesBlocked,
  RepoRulesStatus,
} from '@canopy/protocol/repo-rules';
import { useCanopyClient } from '@canopy/app-state';
import {
  Button,
  ErrorBanner,
  Heading,
  Stack,
} from '@canopy/ui-shared/components';
import { CapabilityGate } from '../capability/CapabilityGate';
import { REPO_RULES_BLOCKED_REASONS } from './repoRulesCopy';
import { Surface } from '@canopy/ui-shared/components';

export interface RepoRulesStatusCardProps {
  readonly workspaceId: string;
  /** Opens the review for this workspace. */
  readonly onReview: () => void;
  /** Change it to reload the saved setting, e.g. after the review closes. */
  readonly refreshToken?: number;
  /**
   * `card` frames the setting on its own. `row` is one settings row, for a
   * page that groups its rows in one box: label and status leading, the
   * actions trailing.
   */
  readonly surface?: 'card' | 'row';
}

type CardState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly status: RepoRulesStatus }
  | { readonly kind: 'error' };

function statusSentence(
  status: RepoRulesStatus,
  blocked: readonly RepoRulesBlocked[],
): string {
  if (
    status.diagnostic === 'invalid' ||
    status.diagnostic === 'unsupported-version'
  )
    return "Off. The saved setting couldn't be read. Review the rules to turn them on again.";
  if (!status.enabled)
    return "Off. Review this project's Cursor rules to use them in new chats.";
  if (blocked.length) {
    const reasons = Array.from(
      new Set(blocked.map(({ reason }) => REPO_RULES_BLOCKED_REASONS[reason])),
    );
    return `Blocked. New chats can't use this project's Cursor rules. ${reasons.join(' ')}`;
  }
  const off = status.disabledRuleIds.length;
  const except =
    off === 0
      ? ''
      : off === 1
        ? ', except 1 turned off'
        : `, except ${off} turned off`;
  return `On. New chats use this project's Cursor rules${except}. Chats already running keep the instructions they started with.`;
}

/**
 * Saved Cursor rules setting for one workspace (CAN-2053), for Project
 * Settings. Shows the saved policy first and never scans the repository, so
 * turning rules off works even when the checkout is unavailable. For enabled
 * rules it then asks `repoRules.check` which repositories new chats can't
 * read, and says why (CAN-6368). Renders nothing on a host without
 * `repoRulesImport`.
 */
export function RepoRulesStatusCard(
  props: RepoRulesStatusCardProps,
): JSX.Element {
  return (
    <CapabilityGate
      when={(capabilities) => capabilities.repoRulesImport === true}
    >
      <RepoRulesStatusCardBody key={props.workspaceId} {...props} />
    </CapabilityGate>
  );
}

function RepoRulesStatusCardBody({
  workspaceId,
  onReview,
  refreshToken = 0,
  surface = 'card',
}: RepoRulesStatusCardProps): JSX.Element {
  const client = useCanopyClient();
  const [state, setState] = useState<CardState>({ kind: 'loading' });
  const [blocked, setBlocked] = useState<readonly RepoRulesBlocked[]>([]);
  const [turningOff, setTurningOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    const current = ++generation.current;
    setBlocked([]);
    client
      .query('repoRules.status', { workspaceId })
      .then((status) => {
        if (generation.current !== current) return;
        setState({ kind: 'ready', status });
        if (!status.enabled) return;
        // The status line and Turn off are already shown; a slow or failed
        // check only leaves the rules shown as on.
        client
          .query('repoRules.check', { workspaceId })
          .then((check) => {
            if (generation.current === current) setBlocked(check.blocked);
          })
          .catch(() => undefined);
      })
      .catch(() => {
        if (generation.current === current) setState({ kind: 'error' });
      });
  }, [client, workspaceId, refreshToken, reload]);

  useEffect(() => {
    const responses = generation;
    return (): void => {
      responses.current += 1;
    };
  }, []);

  const turnOff = (): void => {
    if (turningOff) return;
    const current = generation.current;
    setTurningOff(true);
    setError(null);
    client
      .command('repoRules.apply', { workspaceId, enabled: false })
      .then((status) => {
        if (generation.current !== current) return;
        setTurningOff(false);
        setState({ kind: 'ready', status });
      })
      .catch((cause: unknown) => {
        if (generation.current !== current) return;
        setTurningOff(false);
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : "Couldn't turn off Cursor rules.",
        );
        // A failed turn-off may still be saved (outcomeUnknown); show what is.
        setReload((count) => count + 1);
      });
  };

  const enabled = state.kind === 'ready' && state.status.enabled;
  const statusLine =
    state.kind === 'loading'
      ? 'Checking the saved setting…'
      : state.kind === 'error'
        ? "Couldn't load the saved setting."
        : statusSentence(state.status, blocked);
  if (surface === 'row') {
    return (
      <div
        className="flex flex-col gap-3"
        data-testid="project-settings-repo-rules"
      >
        <div className="flex min-h-10 items-center justify-between gap-6">
          <div className="min-w-0 flex-1 flex flex-col gap-0.5">
            <div className="text-s font-medium fg-primary">Cursor rules</div>
            <p
              className="text-xs text-pretty fg-secondary"
              role="status"
              data-testid="project-settings-repo-rules-status"
            >
              {statusLine}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {enabled ? (
              <Button
                size="compact"
                variant="ghost"
                disabled={turningOff}
                onClick={turnOff}
                data-testid="project-settings-repo-rules-turn-off"
              >
                Turn off
              </Button>
            ) : null}
            <Button
              size="compact"
              onClick={onReview}
              data-testid="project-settings-repo-rules-review"
            >
              Review rules
            </Button>
          </div>
        </div>
        {error ? (
          <ErrorBanner
            errorSource="repo-rules-status-card-body"
            error={error}
          />
        ) : null}
      </div>
    );
  }
  return (
    <Surface
      gap="item"
      variant="outline"
      padding="default"
      data-testid="project-settings-repo-rules"
    >
      <Stack gap="tight">
        <Heading level={3} variant="title">
          Cursor rules
        </Heading>
        <p
          className="text-xs fg-secondary"
          role="status"
          data-testid="project-settings-repo-rules-status"
        >
          {statusLine}
        </p>
      </Stack>
      {error ? (
        <ErrorBanner errorSource="repo-rules-status-card-body" error={error} />
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={onReview}
          data-testid="project-settings-repo-rules-review"
        >
          Review rules
        </Button>
        {enabled ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={turningOff}
            onClick={turnOff}
            data-testid="project-settings-repo-rules-turn-off"
          >
            Turn off
          </Button>
        ) : null}
      </div>
    </Surface>
  );
}
