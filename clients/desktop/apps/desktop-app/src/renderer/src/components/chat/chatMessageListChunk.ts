import type * as ChatMessageListModule from './ChatMessageList';

let loaded: typeof ChatMessageListModule | null = null;
let loading: Promise<typeof ChatMessageListModule> | null = null;

export function loadChatMessageListModule(): Promise<
  typeof ChatMessageListModule
> {
  loading ??= import('./ChatMessageList').then(
    (module) => {
      loaded = module;
      return module;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

export function loadedChatMessageListModule():
  | typeof ChatMessageListModule
  | null {
  return loaded;
}
