import type { ModelGatewayCustodyFailure } from '@canopy/core-runtime/node/vault';

export interface ModelGatewayCustodyCallersGolden {
  readonly useTarget: (kind: 'organization' | 'personal') => Promise<string>;
  readonly fail: (failure: ModelGatewayCustodyFailure) => void;
  readonly check: (organizationId: string) => Promise<unknown>;
  readonly save: (organizationId: string) => Promise<string>;
  readonly shown: (organizationId: string) => Promise<unknown>;
  readonly modelRequests: () => number;
}

export function registerModelGatewayCustodyCallersSuite(
  golden: ModelGatewayCustodyCallersGolden,
): void {
  it.each([
    ['holds no keys yet', 'notSeeded', { valid: true, error: null }, 1],
    ['does not keep keys', 'notServed', { valid: true, error: null }, 1],
    [
      'cannot open its storage',
      'storageUnavailable',
      { rejected: 'Secure storage unavailable' },
      0,
    ],
  ] as const)(
    'answers a check of a key while the background service %s',
    async (_case, kind, answer, asked) => {
      const organizationId = await golden.useTarget('personal');
      golden.fail({ kind });
      expect(await golden.check(organizationId)).toEqual(answer);
      expect(golden.modelRequests()).toBe(asked);
    },
  );

  it.each(['organization', 'personal'] as const)(
    'says that a saved %s key is not used on this computer',
    async (kind) => {
      const organizationId = await golden.useTarget(kind);
      await golden.save(organizationId);
      expect(await golden.shown(organizationId)).toMatchObject({
        hasKey: true,
        storageAvailable: true,
        notUsedOnThisComputer: true,
      });
    },
  );
}
