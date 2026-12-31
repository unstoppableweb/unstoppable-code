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

export const SAMPLE_CHAT_TITLE = 'Dark mode toggle';

const SAMPLE_CHAT_ID = 'appearance-preview-chat';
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

const TURN_GROUP: RemoteControlChatTurnGroup = {
  userMessageId: 'prompt',
  intermediateMessageIds: ['read', 'edit', 'test'],
  finalMessageIds: ['timer'],
  complete: false,
};

export function AppWindowSampleChat(): JSX.Element {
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

const SAMPLE_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;

const SAMPLE_USAGE: UsageIndicatorUsage = {
  contextTokens: 52_000,
  contextWindow: 200_000,
  inputTokens: 48_000,
  outputTokens: 4_000,
  cacheReadInputTokens: 0,
  numTurns: 1,
  model: 'claude-opus-5-5',
};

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
