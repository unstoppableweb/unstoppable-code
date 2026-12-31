import { useEffect } from 'react';
import { create } from 'zustand';
import {
  DEFAULT_CHAT_DETAIL,
  normalizeChatDetail,
  type ChatDetail,
} from '@canopy/protocol/chat-detail';
import type { PreferencesSaveResult } from '@canopy/desktop-shared/types';

export interface ChatDetailState {
  detail: ChatDetail;
  hydrated: boolean;
  setDetail: (detail: ChatDetail) => Promise<void>;
}

let subscribed = false;
let canonicalReadVersion = 0;
let mutationGeneration = 0;
let pendingSaves = 0;
let lastConfirmed: ChatDetail = DEFAULT_CHAT_DETAIL;

function applyCanonicalRead(): void {
  if (typeof window.api?.loadPreferences !== 'function') {
    useChatDetailStore.setState({ hydrated: true });
    return;
  }
  const version = ++canonicalReadVersion;
  void Promise.resolve()
    .then(() => window.api.loadPreferences())
    .then((preferences) => {
      if (version !== canonicalReadVersion || pendingSaves > 0) return;
      lastConfirmed = normalizeChatDetail(preferences.chatDetail);
      useChatDetailStore.setState({ detail: lastConfirmed, hydrated: true });
    })
    .catch(() => {
      if (version !== canonicalReadVersion || pendingSaves > 0) return;
      useChatDetailStore.setState({ hydrated: true });
    });
}

export function ensureChatDetailSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  if (typeof window.api?.onPreferencesSynced === 'function') {
    window.api.onPreferencesSynced(() => {
      applyCanonicalRead();
    });
  }
  applyCanonicalRead();
}

export const useChatDetailStore = create<ChatDetailState>((set, get) => ({
  detail: DEFAULT_CHAT_DETAIL,
  hydrated: false,
  setDetail: async (detail: ChatDetail): Promise<void> => {
    ensureChatDetailSubscription();
    canonicalReadVersion += 1;
    const generation = ++mutationGeneration;
    if (get().detail !== detail) set({ detail });
    pendingSaves += 1;
    let saved: PreferencesSaveResult;
    try {
      saved = await window.api.savePreferences({ chatDetail: detail });
    } catch (error) {
      pendingSaves -= 1;
      if (generation === mutationGeneration) set({ detail: lastConfirmed });
      applyCanonicalRead();
      throw error;
    }
    pendingSaves -= 1;
    if (generation !== mutationGeneration) return;
    lastConfirmed = normalizeChatDetail(saved.chatDetail);
    set({ detail: lastConfirmed, hydrated: true });
  },
}));

export function useChatDetailPreference(): ChatDetail {
  const detail = useChatDetailStore((state) => state.detail);
  useEffect(() => {
    ensureChatDetailSubscription();
  }, []);
  return detail;
}
