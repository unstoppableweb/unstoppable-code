import { useMemo, useState, type JSX } from 'react';
import type {
  RemoteControlChatMessage,
  RemoteControlChatTurnGroup,
} from '@canopy/protocol/remote-control/shell';
import { TurnGroupView } from '@canopy/ui-app/code/TurnGroupView';
import {
  Button,
  ChatComposerShell,
  ChatComposerToolbar,
  ComposerAccessUsage,
  ComposerSendButton,
  ComposerStatusRow,
  ModelPickerTriggerControl,
  ThinkingLevelPanelPicker,
  UsageIndicator,
  type UsageIndicatorUsage,
} from '@canopy/ui-shared/components';
import { ONE_LINE_COMPOSER_CLASS_NAMES } from '@canopy/ui-shared/components/composerLayoutClasses';
import { ClaudeIcon, Plus } from '@canopy/ui-shared/icons/AppIcons';
import { ApprovalModePicker } from '@/components/chat/ApprovalModePicker';

/**
 * The chat in Settings → Appearance's preview: one turn still at work, with
 * a few tool calls behind it and one running, drawn by the app's own turn
 * component. It exists so chat detail has something to change, and the
 * three levels only differ while an agent works: every step as its own row,
 * one folded row with the latest steps kept in view, or one folded row
 * alone. The messages are fixed sample data and never leave the page.
 */
export const SAMPLE_CHAT_TITLE = 'Dark mode toggle';

const SAMPLE_CHAT_ID = 'appearance-preview-chat';
/** How long the sample turn has been working when the preview opens. */
const WORKING_FOR_MS = 12_000;

function message(
  messageId: string,
  role: RemoteControlChatMessage['role'],
  text: string,
  parts?: RemoteControlChatMessage['parts'],
): RemoteControlChatMessage {
  return {
    messageId,
    chatId: SAMPLE_CHAT_ID,
    role,
    text,
    parts,
    status: 'complete',
    createdAtMs: 0,
  };
}

/** One tool call; without `output` it is still running. */
function toolCall(
  toolUseId: string,
  toolName: string,
  input: Record<string, string>,
  output?: string,
): NonNullable<RemoteControlChatMessage['parts']>[number] {
  return {
    kind: 'tool_use',
    data: {
      toolUseId,
      toolName,
      input: JSON.stringify(input),
      ...(output === undefined ? {} : { result: { output, isError: false } }),
    },
  };
}

/** The sample turn's messages, for a turn that started at `startedAt`. */
function sampleMessages(
  startedAt: number,
): readonly RemoteControlChatMessage[] {
  return [
    message(
      'prompt',
      'user',
      'Add a dark mode toggle to Settings that follows the system setting.',
    ),
    message('read', 'assistant', '', [
      toolCall(
        'read-theme',
        'Read',
        { file_path: '/repo/src/theme.ts' },
        'export const theme = {};',
      ),
      toolCall(
        'read-settings',
        'Read',
        { file_path: '/repo/src/settings.tsx' },
        'export function Settings() {}',
      ),
    ]),
    message('edit', 'assistant', '', [
      toolCall(
        'edit-theme',
        'Edit',
        {
          file_path: '/repo/src/theme.ts',
          old_string: 'export const theme = {};',
          new_string: "export const theme = { mode: 'system' };",
        },
        'Updated /repo/src/theme.ts',
      ),
      toolCall(
        'edit-settings',
        'Edit',
        {
          file_path: '/repo/src/settings.tsx',
          old_string: 'export function Settings() {}',
          new_string: 'export function Settings() { return <Toggle />; }',
        },
        'Updated /repo/src/settings.tsx',
      ),
    ]),
    {
      // The step the turn is on: no result yet.
      ...message('test', 'assistant', '', [
        toolCall('run-tests', 'Bash', {
          command: 'pnpm test',
          description: 'Run the tests',
        }),
      ]),
      status: 'streaming',
    },
    {
      ...message('timer', 'system', '', [
        { kind: 'turn_timer', data: { startedAt, completedAt: null } },
      ]),
      status: 'streaming',
    },
  ];
}

/** The turn is still open: its work so far, and the timer that counts it. */
const TURN_GROUP: RemoteControlChatTurnGroup = {
  userMessageId: 'prompt',
  intermediateMessageIds: ['read', 'edit', 'test'],
  finalMessageIds: ['timer'],
  complete: false,
};

export function AppWindowSampleChat(): JSX.Element {
  // The turn started a moment before the preview opened, and its timer
  // counts up from there while the preview is on screen.
  const [startedAt] = useState(() => Date.now() - WORKING_FOR_MS);
  const messagesById = useMemo<
    Readonly<Record<string, RemoteControlChatMessage>>
  >(
    () =>
      Object.fromEntries(
        sampleMessages(startedAt).map((entry) => [entry.messageId, entry]),
      ),
    [startedAt],
  );
  return (
    <TurnGroupView
      turnGroup={TURN_GROUP}
      messagesById={messagesById}
      resultsComplete
      latest
    />
  );
}

const noop = (): void => undefined;

/** The effort levels the sample model offers; High is the one shown. */
const SAMPLE_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;

/** A quarter of the sample model's context in use, so the meter shows. */
const SAMPLE_USAGE: UsageIndicatorUsage = {
  contextTokens: 52_000,
  contextWindow: 200_000,
  inputTokens: 48_000,
  outputTokens: 4_000,
  cacheReadInputTokens: 0,
  numTurns: 1,
  model: 'claude-opus-5-5',
};

/**
 * The composer under the sample chat: the app's own composer box with a
 * draft in it, so its send button is live and takes the theme's accent. The
 * model, effort and access under it are sample words, not this computer's.
 */
export function AppWindowSampleComposer(): JSX.Element {
  return (
    <>
      <ChatComposerShell layout="one-line">
        <ChatComposerToolbar
          inline
          capsuleLayout
          leadingSlot={
            <span className={ONE_LINE_COMPOSER_CLASS_NAMES.leading}>
              <Button iconOnly variant="secondary" size="md" aria-label="Add">
                <Plus size="md" />
              </Button>
            </span>
          }
          trailingSlot={
            <ComposerSendButton
              kind="send"
              onSend={noop}
              disabled={false}
              pending={false}
            />
          }
        />
        <div className={ONE_LINE_COMPOSER_CLASS_NAMES.editor}>
          <div className={ONE_LINE_COMPOSER_CLASS_NAMES.editorContainer}>
            <span className="text-s leading-5 fg-primary">
              Make the toggle remember my choice
            </span>
          </div>
        </div>
      </ChatComposerShell>
      {/* The row under the box, from the controls the chat composer puts
          there (`ChatInput`): the model and its effort lead, the permission
          level and the context meter trail. */}
      <ComposerStatusRow
        fill="start"
        start={
          <>
            <div className="flex min-w-0 items-center">
              <ModelPickerTriggerControl
                icon={
                  <ClaudeIcon size="md" className="shrink-0 fg-secondary" />
                }
                label="Opus 5.5"
                variant="capsule"
                hideChevron
                foldIcon
              />
            </div>
            <ThinkingLevelPanelPicker
              value="high"
              supportedLevels={SAMPLE_EFFORT_LEVELS}
              includeLow
              onChange={noop}
              allowTriggerShrink
              hideTriggerChevron
            />
          </>
        }
        end={
          <ComposerAccessUsage
            access={
              <ApprovalModePicker
                mode="full-access"
                onChange={noop}
                hideTriggerIcon
                hideTriggerChevron
              />
            }
            usage={<UsageIndicator usage={SAMPLE_USAGE} isCodex={false} />}
          />
        }
      />
    </>
  );
}
