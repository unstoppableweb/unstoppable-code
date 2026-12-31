const E2E_TURN_LIFECYCLE_PUBLISHER_KEY =
  '__CANOPY_E2E_PUBLISH_TURN_LIFECYCLE__';

export async function publishTurnLifecycle(electronApp, input) {
  await electronApp.evaluate(
    async (_electron, { key, payload }) => {
      const publish = globalThis[key];
      if (typeof publish !== 'function') {
        throw new Error('E2E turn lifecycle publisher is unavailable');
      }
      await publish(payload);
    },
    { key: E2E_TURN_LIFECYCLE_PUBLISHER_KEY, payload: input },
  );
}
