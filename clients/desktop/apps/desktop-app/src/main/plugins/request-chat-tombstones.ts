import type { ChatPluginOverlayOptions } from './global-plugin-overlay';

export function requestChatTombstones(
  overlay: ChatPluginOverlayOptions,
): ChatPluginOverlayOptions {
  if (overlay === true) return { includeChatTombstones: true };
  if (typeof overlay === 'object' && overlay.draft !== true)
    return { ...overlay, includeChatTombstones: true };
  return overlay;
}
