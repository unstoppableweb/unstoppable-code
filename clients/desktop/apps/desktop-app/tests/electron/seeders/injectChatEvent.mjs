const E2E_CHAT_EVENT_INGESTOR_KEY = '__CANOPY_E2E_INGEST_CHAT_EVENT__';

export async function injectChatEvent(electronApp, event) {
  if (!electronApp) {
    throw new Error('injectChatEvent requires an electronApp');
  }
  if (!event || typeof event !== 'object') {
    throw new Error('injectChatEvent requires a chat event payload');
  }

  await electronApp.evaluate(
    async (_electron, { key, payload }) => {
      const ingest = globalThis[key];
      if (typeof ingest !== 'function') {
        throw new Error('Canonical E2E chat-event ingress is unavailable');
      }
      await ingest(payload);
    },
    { key: E2E_CHAT_EVENT_INGESTOR_KEY, payload: event },
  );
}
