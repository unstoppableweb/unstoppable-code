'use client';

import { memo, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type {
  ClaudeModsChatContext,
  ClaudeProjectServers,
} from '@canopy/protocol/claude-mods';
import {
  ClaudeModsSkippedRow,
  claudeModsSkippedPluginName,
  ErrorBanner,
  Notice,
  NoticeButton,
  NoticeList,
} from '@canopy/ui-shared/components';
import { CLAUDE_PROJECT_SERVERS_COPY } from './claudeModsCopy';
import { claudeProjectServersErrorText } from './claudeProjectServersModel';
import { useClaudeMods } from './useClaudeMods';

const dismissedByChat = new Map<string, ReadonlySet<string>>();
const NONE: ReadonlySet<string> = new Set();

const keyOf = ({ pluginId, contentDigest }: ClaudeProjectServers): string =>
  `${pluginId}:${contentDigest}`;

export interface ClaudeProjectServersNoticeProps {
  readonly context: ClaudeModsChatContext;
  readonly onAnotherComputer?: boolean;
}

function InteractiveClaudeProjectServersNotice({
  context,
  onAnotherComputer = false,
}: ClaudeProjectServersNoticeProps): JSX.Element | null {
  const { state, pending, error, update } = useClaudeMods(
    undefined,
    context,
    true,
  );
  const [dismissed, setDismissed] = useState(
    () => dismissedByChat.get(context.chatId) ?? NONE,
  );
  const [answered, setAnswered] = useState(NONE);
  const copy = CLAUDE_PROJECT_SERVERS_COPY;
  const isAllowedHere = (each: ClaudeProjectServers): boolean =>
    each.answer === 'allowed' && answered.has(keyOf(each));
  const shown = (state?.enabled ? (state.projectServers ?? []) : []).filter(
    (each) =>
      !dismissed.has(keyOf(each)) &&
      (each.answer === 'none' ||
        each.answer === 'changed' ||
        isAllowedHere(each)),
  );
  const [first] = shown;
  if (!first) return null;
  const allAllowed = shown.every(isAllowedHere);
  const names = shown.map(({ pluginId }) =>
    claudeModsSkippedPluginName(pluginId),
  );
  const project = first.project ?? first.folder;

  const answer = (
    { pluginId, contentDigest }: ClaudeProjectServers,
    allowed: boolean,
  ): void => {
    setAnswered(
      (current) => new Set([...current, `${pluginId}:${contentDigest}`]),
    );
    update({
      action: 'answer-project-servers',
      pluginId,
      contentDigest,
      allowed,
    });
  };

  return (
    <Notice
      intent={allAllowed ? 'positive' : 'neutral'}
      role="none"
      data-testid="claude-project-servers-notice"
      data-chat-notice=""
      title={
        allAllowed
          ? copy.allowedTitle(names, project)
          : copy.title(names, project)
      }
      onDismiss={(): void => {
        const next = new Set([...dismissed, ...shown.map(keyOf)]);
        dismissedByChat.set(context.chatId, next);
        setDismissed(next);
      }}
    >
      {allAllowed
        ? copy.allowedMessage
        : copy.message(shown.length, first.folder, onAnotherComputer)}
      <NoticeList>
        {shown.map((each) => (
          <ClaudeModsSkippedRow
            key={keyOf(each)}
            pluginId={each.pluginId}
            reason="not-admitted"
            reasonText={
              isAllowedHere(each)
                ? allAllowed
                  ? null
                  : copy.allowedRow
                : each.answer === 'changed'
                  ? copy.changed
                  : null
            }
            detail={copy.servers(each)}
            {...(isAllowedHere(each)
              ? {}
              : {
                  actions: (
                    <>
                      <NoticeButton
                        variant="secondary"
                        disabled={pending}
                        aria-label={copy.refuseLabel(each.pluginId)}
                        data-testid="claude-project-servers-refuse"
                        onClick={(): void => answer(each, false)}
                      >
                        {copy.refuse}
                      </NoticeButton>
                      <NoticeButton
                        variant="primary"
                        disabled={pending}
                        aria-label={copy.allowLabel(each.pluginId)}
                        data-testid="claude-project-servers-allow"
                        onClick={(): void => answer(each, true)}
                      >
                        {copy.allow}
                      </NoticeButton>
                    </>
                  ),
                })}
          />
        ))}
      </NoticeList>
      {error ? (
        <ErrorBanner
          errorSource="claude-project-servers-error"
          className=""
          testId="claude-project-servers-error"
          error={claudeProjectServersErrorText(error)}
        />
      ) : null}
    </Notice>
  );
}

function ClaudeProjectServersNoticeComponent(
  props: ClaudeProjectServersNoticeProps,
): JSX.Element | null {
  return useOptionalCanopyClient() ? (
    <InteractiveClaudeProjectServersNotice {...props} />
  ) : null;
}

export const ClaudeProjectServersNotice = memo(
  ClaudeProjectServersNoticeComponent,
);
