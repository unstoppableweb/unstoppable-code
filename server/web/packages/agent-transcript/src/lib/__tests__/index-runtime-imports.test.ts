// The renderer evaluates this package's index at startup. The protocol schema
// barrels cost about 23 MB of heap to evaluate, so the index must not load them.
jest.mock('@canopy/protocol/canopy-core', () => {
  throw new Error('The index loaded @canopy/protocol/canopy-core');
});
jest.mock('@canopy/protocol/canopy-core/core', () => {
  throw new Error('The index loaded @canopy/protocol/canopy-core/core');
});

describe('agent-transcript index runtime imports', () => {
  it('loads without the protocol schema barrels', async () => {
    const transcript = await import('../../index');
    expect(typeof transcript.overlayStreamBackedDelegationCard).toBe(
      'function',
    );
    expect(typeof transcript.persistedDelegationSnapshot).toBe('function');
  });
});

describe('CAN-9199: chat-state runtime exports', () => {
  it('exports only the four literal string arrays as runtime values', async () => {
    const modules = await Promise.all([
      import('../../chat-state/activity-panel'),
      import('../../chat-state/assistant-mode'),
      import('../../chat-state/browser'),
      import('../../chat-state/chat-send-actions'),
      import('../../chat-state/code-review'),
      import('../../chat-state/deferred-tools'),
      import('../../chat-state/execution-types'),
      import('../../chat-state/github'),
      import('../../chat-state/invocable-inventory'),
      import('../../chat-state/memory-sync'),
      import('../../chat-state/model-harnesses'),
      import('../../chat-state/pipeline'),
      import('../../chat-state/types'),
    ]);
    const exported = modules.flatMap((moduleExports) =>
      Object.entries(moduleExports),
    );
    expect(exported.map(([name]) => name).sort()).toEqual([
      'APP_ADVISOR_REPO_RULES_MODAL_SOURCES',
      'EXTERNAL_PROJECT_PROVIDERS',
      'PLUGINS_MANAGEMENT_SECTIONS',
      'TELEMETRY_SHARING_SCOPES',
    ]);
    for (const [, value] of exported) {
      expect(
        Array.isArray(value) &&
          value.every((entry: unknown) => typeof entry === 'string'),
      ).toBe(true);
    }
  });
});
