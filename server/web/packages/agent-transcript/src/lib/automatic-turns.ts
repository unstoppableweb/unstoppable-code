import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import type { PersistedChatMessage } from '../types';
import { isRootUserTurnBoundary } from './turn-boundary';

export interface PromptOrigin {
  readonly id: string;
  readonly joinsTurn: boolean;
  readonly automatic: boolean;
  readonly resume?: { readonly of: string | undefined };
}

export interface AutomaticTurns {
  readonly turns: ReadonlySet<string>;
  readonly resumes: ReadonlySet<string>;
}

const START_NOTICE_SUFFIX = '-automation-info';

export function scheduledPromptIdOf(notice: {
  readonly id: string;
  readonly named: boolean;
}): string | undefined {
  return notice.named && notice.id.endsWith(START_NOTICE_SUFFIX)
    ? notice.id.slice(0, -START_NOTICE_SUFFIX.length)
    : undefined;
}

export function isScheduledPromptId(id: string): boolean {
  return id.startsWith('automation-');
}

export function collectAutomaticTurns(
  prompts: readonly PromptOrigin[],
): AutomaticTurns {
  const turns = new Set<string>();
  const resumes = new Set<string>();
  let current: string | undefined;
  for (const { id, joinsTurn, automatic, resume } of prompts) {
    if (joinsTurn) {
      if (!automatic && current !== undefined) turns.delete(current);
      continue;
    }
    current = id;
    const continues = resume?.of !== undefined && turns.has(resume.of);
    if (continues) resumes.add(id);
    if (resume ? continues : automatic) turns.add(id);
  }
  return { turns, resumes };
}

const AUTOMATIC_SOURCES: ReadonlySet<string | undefined> = new Set([
  'agent',
  'hook',
  'watcher',
]);

function joinsTurn(message: PersistedChatMessage): boolean {
  return message.blocks.some(
    (block) =>
      block.type === 'text' &&
      (block.steering?.startsTurn === false ||
        block.asyncQuestionAnswer?.startsTurn === false),
  );
}

export function persistedAutomaticTurns(
  messages: readonly PersistedChatMessage[],
): AutomaticTurns {
  const scheduled = new Set(
    messages.flatMap(({ id, role, blocks }) => {
      if (role !== 'system') return [];
      const named = blocks.some(
        (block) => block.type === 'automation_info' && !!block.activityName,
      );
      return scheduledPromptIdOf({ id, named }) ?? [];
    }),
  );
  return collectAutomaticTurns(
    messages.flatMap((message): PromptOrigin[] => {
      if (
        message.role !== 'user' ||
        message.parentBlockId ||
        message.parentToolUseId
      )
        return [];
      const joins = joinsTurn(message);
      if (!joins && !isRootUserTurnBoundary(message)) return [];
      const { id, userMessageSource: source } = message;
      return [
        {
          id,
          joinsTurn: joins,
          automatic:
            message.voiceHandoff === undefined &&
            (message.agentSent !== undefined ||
              message.watcherFired !== undefined ||
              AUTOMATIC_SOURCES.has(source) ||
              isScheduledPromptId(id) ||
              scheduled.has(id)),
          ...(source === 'auto_resume' && {
            resume: {
              of: readAutoResumeMetadata(message.autoResume)
                ?.resumesUserMessageId,
            },
          }),
        },
      ];
    }),
  );
}

export function endsInAutomaticTurn(
  messages: readonly PersistedChatMessage[],
): boolean {
  const latest = messages.filter(isRootUserTurnBoundary).pop();
  return (
    latest !== undefined &&
    persistedAutomaticTurns(messages).turns.has(latest.id)
  );
}
