import { useState, type JSX } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { CHAT_UNIT_LABEL, ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  botIdForProjectId,
  APP_ADVISOR_BOT_ID,
} from '@canopy/protocol/chat-targets';
import {
  Button,
  ErrorBanner,
  FORM_FIELD_LABEL_CLASS,
} from '@canopy/ui-shared/components';
import { openChatTurnDestination } from '../resolveAutomationRunDestination';
import type { WorktreeSessionTarget } from '../worktreeSessionPrompt';

/** A chat saved without a title. */
export const USAGE_CHECK_UNTITLED_CHAT_LABEL = `Untitled ${CHAT_UNIT_LABEL.toLowerCase()}`;

/** A custom Bot the Bots registry doesn't list (Bots off, not loaded, deleted). */
export const USAGE_CHECK_UNAVAILABLE_BOT_LABEL = 'Unavailable Bot';

/** A project chat's check saved without its project's name. */
export const USAGE_CHECK_UNNAMED_PROJECT_LABEL = 'Project';

/** One part of the destination's name; user-authored parts are masked. */
interface DestinationPart {
  readonly key: string;
  readonly label: string;
  readonly userAuthored: boolean;
}

/**
 * CAN-9862: the destination of a usage check ("Resume chat when … is back"),
 * read-only. The check was made for one chat's interruption (an Orchestrator,
 * Bot or project chat), and main refuses any save that changes its chat, so the
 * editor names that chat instead of offering the Target controls. The names
 * are the ones saved when the check was made; Open chat checks the chat
 * still exists.
 */
export function UsageCheckDestinationField({
  target,
}: {
  readonly target: WorktreeSessionTarget;
}): JSX.Element {
  const snapshot = useSharedBotsSnapshot();
  const [openError, setOpenError] = useState<string | null>(null);
  const botId = botIdForProjectId(target.workspaceId);
  const customBot =
    botId === null ||
    botId === APP_ADVISOR_BOT_ID ||
    snapshot.status !== 'ready'
      ? undefined
      : snapshot.bots.find(
          (bot) => bot.botId === botId && bot.deletedAt === null,
        );
  // A Bot chat is named by its Bot; a project chat by its project and
  // worktree as saved when the check was made.
  const place: DestinationPart[] =
    botId === APP_ADVISOR_BOT_ID
      ? [{ key: 'bot', label: ORCHESTRATOR_LABEL, userAuthored: false }]
      : botId !== null
        ? [
            customBot
              ? { key: 'bot', label: customBot.name, userAuthored: true }
              : {
                  key: 'bot',
                  label: USAGE_CHECK_UNAVAILABLE_BOT_LABEL,
                  userAuthored: false,
                },
          ]
        : [
            target.workspaceName?.trim()
              ? {
                  key: 'project',
                  label: target.workspaceName.trim(),
                  userAuthored: true,
                }
              : {
                  key: 'project',
                  label: USAGE_CHECK_UNNAMED_PROJECT_LABEL,
                  userAuthored: false,
                },
            ...(target.worktreeName?.trim()
              ? [
                  {
                    key: 'worktree',
                    label: target.worktreeName.trim(),
                    userAuthored: true,
                  },
                ]
              : []),
          ];
  const parts: DestinationPart[] = [
    ...place,
    {
      key: 'chat',
      label: target.chatTitle?.trim() || USAGE_CHECK_UNTITLED_CHAT_LABEL,
      userAuthored: Boolean(target.chatTitle?.trim()),
    },
  ];
  return (
    <div
      role="group"
      aria-label="Destination"
      className="flex flex-col gap-1.5"
      data-testid="automations-form-usage-check-destination"
    >
      <span className={FORM_FIELD_LABEL_CLASS}>Destination</span>
      <div className="flex flex-col gap-1 text-xs">
        <span className="fg-primary">
          {parts.map((part, index) => (
            <span key={part.key}>
              {index > 0 ? ' · ' : null}
              {/* Bot, project, worktree and chat names are user-authored. */}
              <span
                className={
                  part.userAuthored ? POSTHOG_REPLAY_MASK_CLASS : undefined
                }
                data-testid={`automations-form-usage-check-${part.key}`}
              >
                {part.label}
              </span>
            </span>
          ))}
        </span>
        <span className="text-2xs fg-secondary">
          This check resumes this {CHAT_UNIT_LABEL.toLowerCase()} when usage is
          back, so its destination can&apos;t be changed.
        </span>
        <Button
          className="self-start"
          variant="link"
          onClick={(): void => {
            setOpenError(null);
            void openChatTurnDestination({
              projectId: target.workspaceId,
              worktreeId: target.worktreeId,
              chatId: target.chatId,
            }).then((result) => {
              if (!result.ok) setOpenError(result.error);
            });
          }}
          data-testid="automations-form-usage-check-open-chat"
        >
          Open {CHAT_UNIT_LABEL.toLowerCase()}
        </Button>
        <ErrorBanner
          errorSource="automations-form-usage-check-open-chat"
          className=""
          error={openError}
        />
      </div>
    </div>
  );
}
