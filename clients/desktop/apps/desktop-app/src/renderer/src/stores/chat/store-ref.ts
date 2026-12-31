import type { StoreApi, UseBoundStore } from 'zustand';
import type { ChatState } from './state';

type ChatStoreApi = UseBoundStore<StoreApi<ChatState>>;

let api: ChatStoreApi | undefined;

export function registerChatStoreApi(instance: ChatStoreApi): void {
  api = instance;
}

export function chatStoreApi(): ChatStoreApi {
  if (!api) {
    throw new Error('chat store API accessed before registration');
  }
  return api;
}

export function tryChatStoreApi(): ChatStoreApi | undefined {
  return api;
}
