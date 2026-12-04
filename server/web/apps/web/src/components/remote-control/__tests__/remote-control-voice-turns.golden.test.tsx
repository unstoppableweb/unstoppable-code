/** @jest-environment jsdom */
/**
 * Saved voice mode turns on the web (CAN-8619). A paired computer saves both
 * sides of each voice turn (CAN-8468) as `voice_turn` blocks on `system`
 * messages. The Remote Control projection carries them as `voice_turn` parts,
 * and the web transcript shows them where the desktop does: the person's
 * bubble and the voice agent's reply with the voice glyph, still in view when
 * a finished turn folds under its work header. Before, the projection
 * dropped them and the web showed nothing.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { persistedMessageToRemoteControlWireMessage } from '@canopy/agent-transcript/remote-control/remote-control-wire-message';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import {
  computeIncrementalTurnGroups,
  createEmptyTurnGroupCache,
} from '@canopy/app-state';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import { ChatTranscript } from '@canopy/ui-app';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { isRemoteControlChatParts } from '@/lib/canopy-client/remote-control-chat-validation';
import { ChatMessageRenderer } from '../chat/message-renderer';
import type { RemoteControlChatMessageView } from '../remote-control-types';

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CHAT_ID = 'chat-1';
const SAID = 'What did the build say?';
const REPLIED = 'It passed. Want me to open the pull request?';

function voiceTurn(
  id: string,
  speaker: 'user' | 'agent',
  text: string,
  timestamp: number,
): PersistedChatMessage {
  return {
    id,
    role: 'system',
    timestamp,
    blocks: [
      { type: 'voice_turn', speaker, text, timestamp, sessionId: 'voice-1' },
    ],
  };
}

/** A finished turn with work, its answer, then a voice exchange after it. */
const SAVED: PersistedChatMessage[] = [
  {
    id: 'user-1',
    role: 'user',
    timestamp: 1_000,
    blocks: [{ type: 'text', text: 'Run the build' }],
  },
  {
    id: 'assistant-1',
    role: 'assistant',
    timestamp: 2_000,
    blocks: [
      {
        type: 'tool_use',
        toolUseId: 'tool-1',
        toolName: 'Bash',
        input: JSON.stringify({ command: 'pnpm build' }),
      },
      {
        type: 'tool_result',
        toolUseId: 'tool-1',
        toolName: 'Bash',
        output: 'Done',
        isError: false,
      },
    ],
  },
  {
    id: 'assistant-2',
    role: 'assistant',
    timestamp: 3_000,
    blocks: [{ type: 'text', text: 'The build finished.' }],
  },
  voiceTurn('voice-a', 'user', SAID, 4_000),
  voiceTurn('voice-b', 'agent', REPLIED, 5_000),
];

function project(): RemoteControlChatMessage[] {
  return SAVED.map((message) =>
    persistedMessageToRemoteControlWireMessage(
      { scope: 'worktree', chatId: CHAT_ID, message },
      undefined,
    ),
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function byTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

function expectVoiceTurnsShown(): void {
  const said = byTestId('chat-voice-turn-user');
  expect(said?.textContent).toContain(SAID);
  expect(said?.querySelector(`.${REPLAY_BLOCK_CLASS}`)).not.toBeNull();
  const reply = byTestId('chat-voice-turn-agent');
  expect(reply?.textContent).toContain(REPLIED);
  expect(reply?.querySelector('[aria-label="Voice agent"]')).not.toBeNull();
  // Each lays itself out as on desktop, outside the prose inset of a
  // message row, so the person's bubble spans the column.
  for (const turn of [said, reply])
    expect(
      turn?.closest(
        '[data-testid="chat-message"], [data-testid="remote-control-chat-message"]',
      ),
    ).toBeNull();
  // The exchange reads in the order it was spoken.
  expect(
    said !== null &&
      reply !== null &&
      (said.compareDocumentPosition(reply) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
  ).toBe(true);
}

describe('saved voice turns on the web (CAN-8619)', () => {
  it('travel as voice_turn parts the web accepts', () => {
    const [, , , said, reply] = project();
    expect(said?.parts).toEqual([
      {
        kind: 'voice_turn',
        data: { speaker: 'user', text: SAID, occurredAt: 4_000 },
      },
    ]);
    expect(reply?.parts?.[0]?.kind).toBe('voice_turn');
    expect(isRemoteControlChatParts(said?.parts)).toBe(true);
  });

  it('show in a finished turn folded under its work header, and expanded', () => {
    const messages = project();
    const turnGroups = computeIncrementalTurnGroups(
      CHAT_ID,
      messages,
      createEmptyTurnGroupCache(),
    );
    act(() => {
      root.render(
        <ChatTranscript
          chatId={CHAT_ID}
          messages={messages}
          turnGroups={turnGroups}
          status="idle"
        />,
      );
    });
    const toggle = (): HTMLElement | null | undefined =>
      byTestId('turn-work-header')?.querySelector<HTMLElement>(
        '[aria-expanded]',
      );
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('pnpm build');
    expectVoiceTurnsShown();

    act(() => toggle()?.click());
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('pnpm build');
    expectVoiceTurnsShown();
  });

  it('show in a standalone chat’s transcript', () => {
    const view = (
      message: RemoteControlChatMessage | undefined,
    ): RemoteControlChatMessageView => ({
      scope: 'standalone',
      localChatId: CHAT_ID,
      localMessageId: message?.messageId ?? '',
      role: message?.role ?? 'system',
      status: message?.status ?? 'complete',
      content: message?.text ?? '',
      occurredAt: new Date(message?.createdAtMs ?? 0).toISOString(),
      parts: message?.parts,
    });
    const [, , , said, reply] = project();
    act(() => {
      root.render(
        <>
          <ChatMessageRenderer message={view(said)} />
          <ChatMessageRenderer message={view(reply)} />
        </>,
      );
    });
    expectVoiceTurnsShown();
  });
});
