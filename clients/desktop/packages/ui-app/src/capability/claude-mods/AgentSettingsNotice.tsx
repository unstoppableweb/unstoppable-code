'use client';

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useCanopyClient, useOptionalCanopyClient } from '@canopy/app-state';
import type {
  AgentSettingsQuestion,
  ClaudeModsChatContext,
  ClaudeModsUpdateErrorCode,
} from '@canopy/protocol/claude-mods';
import {
  ErrorBanner,
  Notice,
  NoticeButton,
  NoticeList,
} from '@canopy/ui-shared/components';
import {
  AGENT_SETTINGS_COPY,
  CLAUDE_MODS_UPDATE_ERROR_COPY,
} from './claudeModsCopy';

const READ_EVERY_MS = 15_000;
const dismissedByChat = new Map<string, string>();

const keyOf = ({ files, waitingMessageId }: AgentSettingsQuestion): string =>
  JSON.stringify([
    waitingMessageId,
    files.map(({ path, fingerprint }) => [path, fingerprint]),
  ]);

export interface AgentSettingsNoticeProps {
  readonly context: ClaudeModsChatContext;
}

function InteractiveAgentSettingsNotice({
  context: { projectId, worktreeId, chatId, repoId },
}: AgentSettingsNoticeProps): JSX.Element | null {
  const client = useCanopyClient();
  const [question, setQuestion] = useState<AgentSettingsQuestion | null>(null);
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<
    ClaudeModsUpdateErrorCode | 'request-failed' | null
  >(null);
  const [dismissed, setDismissed] = useState(() => dismissedByChat.get(chatId));
  const isMounted = useRef(true);

  const read = useCallback(async (): Promise<void> => {
    try {
      const { agentSettings = null } = await client.query('claudeMods.get', {
        agentSettings: true,
        context: {
          projectId,
          worktreeId,
          chatId,
          ...(repoId !== undefined && { repoId }),
        },
      });
      if (isMounted.current) setQuestion(agentSettings);
    } catch {}
  }, [client, projectId, worktreeId, chatId, repoId]);

  useEffect(() => {
    isMounted.current = true;
    const readNow = (): void => {
      if (document.visibilityState === 'visible') void read();
    };
    readNow();
    const timer = setInterval(readNow, READ_EVERY_MS);
    window.addEventListener('focus', readNow);
    return (): void => {
      isMounted.current = false;
      clearInterval(timer);
      window.removeEventListener('focus', readNow);
    };
  }, [read]);

  if (!question || dismissed === keyOf(question)) return null;
  const { files, unsearched, project } = question;
  if (files.length === 0 && !unsearched) return null;
  const copy = AGENT_SETTINGS_COPY;

  const allow = async (): Promise<void> => {
    setIsPending(true);
    setError(null);
    try {
      const result = await client.command('claudeMods.update', {
        action: 'agree-agent-settings',
        files: files.map(({ path, fingerprint }) => ({ path, fingerprint })),
        context: {
          projectId,
          worktreeId,
          chatId,
          ...(repoId !== undefined && { repoId }),
        },
      });
      if (!isMounted.current) return;
      if (result.ok) setQuestion(result.state.agentSettings ?? null);
      else {
        setError(result.code);
        await read();
      }
    } catch {
      if (isMounted.current) setError('request-failed');
    } finally {
      if (isMounted.current) setIsPending(false);
    }
  };

  return (
    <Notice
      intent="neutral"
      role="none"
      data-testid="agent-settings-notice"
      data-chat-notice=""
      title={copy.title(project)}
      onDismiss={(): void => {
        const key = keyOf(question);
        dismissedByChat.set(chatId, key);
        setDismissed(key);
      }}
      {...(files.length > 0 && {
        actions: (
          <NoticeButton
            variant="primary"
            disabled={isPending}
            data-testid="agent-settings-allow"
            onClick={(): void => void allow()}
          >
            {copy.allow}
          </NoticeButton>
        ),
      })}
    >
      {files.length > 0 ? copy.message : copy.unsearched}
      {files.length > 0 ? (
        <NoticeList>
          {files.map(({ path, kind }) => (
            <li key={path} className="break-all">
              {copy.kinds[kind]}: {path}
            </li>
          ))}
        </NoticeList>
      ) : null}
      {error ? (
        <ErrorBanner
          errorSource="agent-settings-error"
          className=""
          testId="agent-settings-error"
          error={
            error === 'digest-changed'
              ? copy.changedWhileAsking
              : CLAUDE_MODS_UPDATE_ERROR_COPY[error]
          }
        />
      ) : null}
    </Notice>
  );
}

function AgentSettingsNoticeComponent(
  props: AgentSettingsNoticeProps,
): JSX.Element | null {
  return useOptionalCanopyClient() ? (
    <InteractiveAgentSettingsNotice
      key={JSON.stringify(props.context)}
      {...props}
    />
  ) : null;
}

export const AgentSettingsNotice = memo(AgentSettingsNoticeComponent);
