'use client';

import {
  createContext,
  createElement,
  useContext,
  type JSX,
  type ReactNode,
} from 'react';
import type { PersistedVisualReference } from '@canopy/agent-transcript/types';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';

export type ChatVisualOwner = {
  messageId: string;
  toolUseId: string;
  reference: PersistedVisualReference;
};

export type ChatVisualHost = {
  read(owner: ChatVisualOwner, signal: AbortSignal): Promise<Uint8Array>;
  openLink(url: string): void;
  sourceKey?: string;
  expand?(owner: ChatVisualOwner): boolean | Promise<boolean>;
  frameUrl?: string;
  share?(owner: ChatVisualOwner, anchor?: HTMLElement | null): void;
  shareSource?(owner: ChatVisualOwner): SharedArtifactSource;
};

const ChatVisualHostContext = createContext<ChatVisualHost | null>(null);

export function ChatVisualHostProvider({
  value,
  children,
}: {
  value: ChatVisualHost | null;
  children: ReactNode;
}): JSX.Element {
  return createElement(ChatVisualHostContext.Provider, { value }, children);
}

export function useChatVisualHost(): ChatVisualHost | null {
  return useContext(ChatVisualHostContext);
}

export const CHAT_VISUAL_TEST_IDS = Object.freeze({
  block: 'chat-visual-block',
  frame: 'chat-visual-frame',
  interactButton: 'chat-visual-interact-button',
  expandButton: 'chat-visual-expand-button',
  sourceButton: 'chat-visual-source-button',
  dialog: 'chat-visual-dialog',
  panel: 'chat-visuals-panel',
  panelItem: 'chat-visuals-panel-item',
  sourceView: 'chat-visual-source-view',
  saveButton: 'chat-visual-save-button',
  shareButton: 'chat-visual-share-button',
  shareState: 'chat-visual-share-state',
  unavailableState: 'chat-visual-unavailable-state',
  errorState: 'chat-visual-error-state',
  retryButton: 'chat-visual-retry-button',
});
