import type {
  LegacySecretReport,
  LegacySecretSlot,
} from '@canopy/protocol/canopy-core';

export interface LegacySecretSource {
  readonly slot: LegacySecretSlot;
  readonly generation: () => Promise<string | null>;
  readonly held: (generation: string) => Promise<boolean | null>;
}

export type LegacySecretState =
  | 'none'
  | 'imported'
  | 'needs_app_once'
  | 'unchecked';

export async function legacySecretState(
  source: LegacySecretSource,
  vaultUsable = true,
): Promise<LegacySecretState> {
  try {
    const generation = await source.generation();
    if (generation === null) return 'none';
    const held = vaultUsable ? await source.held(generation) : null;
    if (held === null) return 'unchecked';
    return held ? 'imported' : 'needs_app_once';
  } catch {
    return 'unchecked';
  }
}

export async function legacySecretNeedsApp(
  source: LegacySecretSource,
): Promise<boolean> {
  return (await legacySecretState(source)) === 'needs_app_once';
}

export async function readLegacySecretReport(
  sources: readonly LegacySecretSource[],
  vaultUsable: boolean,
): Promise<LegacySecretReport> {
  const states = await Promise.all(
    sources.map(async (source) => ({
      slot: source.slot,
      state: await legacySecretState(source, vaultUsable),
    })),
  );
  const slotsIn = (wanted: LegacySecretState): LegacySecretSlot[] =>
    states.filter(({ state }) => state === wanted).map(({ slot }) => slot);
  return {
    needsAppOnce: slotsIn('needs_app_once'),
    unchecked: slotsIn('unchecked'),
  };
}
