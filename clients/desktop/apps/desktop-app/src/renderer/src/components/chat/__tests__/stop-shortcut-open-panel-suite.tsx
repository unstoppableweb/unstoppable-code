import { act, useState, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChatSecretsChip } from '@canopy/ui-shared/components/chat/ChatSecretsChip';
import {
  useCancelRunningChatShortcut,
  useCancelShortcutConfirmationStore,
} from '../useCancelRunningChatShortcut';

const CHAT = 'chat-with-a-secret';
const PANEL = '[data-testid="chat-secrets-popover"]';

function RunningChat({ onStop }: { readonly onStop: () => void }): JSX.Element {
  const [names, setNames] = useState(['STRIPE_SECRET_KEY']);
  useCancelRunningChatShortcut({
    enabled: true,
    chatKey: CHAT,
    onCancel: onStop,
  });
  return (
    <ChatSecretsChip
      secrets={names.map((name) => ({ name, lastUsedAt: null }))}
      onRevoke={(revoked): void =>
        setNames((current) => current.filter((name) => name !== revoked))
      }
    />
  );
}

function press(selector: string): void {
  const button = document.querySelector<HTMLElement>(selector);
  if (!button) throw new Error(`Nothing on screen for ${selector}`);
  act(() => {
    button.focus();
    button.click();
  });
}

function pressEscape(): void {
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

export function registerStopShortcutOpenPanelSuite(): void {
  describe('CAN-9908: Escape with a panel open while the agent works', () => {
    let host: HTMLElement;
    let root: Root;
    let stops: number;

    beforeEach(() => {
      stops = 0;
      host = document.body.appendChild(document.createElement('div'));
      root = createRoot(host);
      act(() =>
        root.render(
          <RunningChat
            onStop={(): void => {
              stops += 1;
            }}
          />,
        ),
      );
    });

    afterEach(() => {
      act(() => root.unmount());
      host.remove();
      useCancelShortcutConfirmationStore.setState({ armedChatKey: null });
    });

    it('closes the secrets panel after its last secret is revoked, and does not start to stop the agent', () => {
      press('[data-testid="chat-secrets-chip"]');
      press('[data-testid="chat-secrets-revoke"]');
      expect(document.querySelector(PANEL)?.textContent).toContain(
        'No secrets.',
      );
      expect(document.activeElement).toBe(document.body);

      pressEscape();
      expect(document.querySelector(PANEL)).toBeNull();
      expect(
        useCancelShortcutConfirmationStore.getState().armedChatKey,
      ).toBeNull();
      expect(stops).toBe(0);

      pressEscape();
      expect(stops).toBe(0);
      expect(useCancelShortcutConfirmationStore.getState().armedChatKey).toBe(
        CHAT,
      );
      pressEscape();
      expect(stops).toBe(1);
    });
  });
}
