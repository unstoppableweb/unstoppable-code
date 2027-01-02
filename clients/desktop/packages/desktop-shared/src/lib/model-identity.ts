import { normalizeCursorIdentity } from '../types';
import { normalizeGovernedModelId } from './model-policy';

const DATE_SUFFIX = /-20\d{6}(?=(\[[^\]]*\])?$)/;
const VARIANT_SUFFIX = /\[[^\]]*\]$/;

export interface ModelIdentityKeyOptions {
  readonly stripVariant?: boolean;
}

export function modelIdentityKey(
  id: string,
  options: ModelIdentityKeyOptions = {},
): string | undefined {
  if (id === '') return undefined;
  const governed = normalizeGovernedModelId(id);
  if (governed === undefined || governed === '') return undefined;
  let key = normalizeCursorIdentity(governed).toLowerCase();
  key = key.replace(DATE_SUFFIX, '');
  if (options.stripVariant === true) key = key.replace(VARIANT_SUFFIX, '');
  return key === '' ? undefined : key;
}

export interface ModelIdentityCandidate {
  readonly id: string;
  readonly gatewayId?: string;
}

type TierResult<T> =
  | { readonly kind: 'match'; readonly candidate: T }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'none' };

function uniqueMatch<T>(matches: readonly T[]): TierResult<T> {
  const [only] = matches;
  if (only === undefined) return { kind: 'none' };
  return matches.length === 1
    ? { kind: 'match', candidate: only }
    : { kind: 'ambiguous' };
}

function candidateKeys(
  candidate: ModelIdentityCandidate,
  options: ModelIdentityKeyOptions,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const id of [candidate.id, candidate.gatewayId]) {
    if (id === undefined) continue;
    const key = modelIdentityKey(id, options);
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

export function findEquivalentModel<T extends ModelIdentityCandidate>(
  targetId: string,
  candidates: readonly T[],
  options: {
    readonly allowVariantFallback?: boolean;
  } = {},
): T | undefined {
  if (targetId === '' || candidates.length === 0) return undefined;

  const exact = candidates.find((candidate) => candidate.id === targetId);
  if (exact !== undefined) return exact;
  const byGatewayId = uniqueMatch(
    candidates.filter((candidate) => candidate.gatewayId === targetId),
  );
  if (byGatewayId.kind === 'match') return byGatewayId.candidate;
  if (byGatewayId.kind === 'ambiguous') return undefined;

  const tiers: ModelIdentityKeyOptions[] =
    options.allowVariantFallback === false
      ? [{}]
      : [{}, { stripVariant: true }];
  for (const keyOptions of tiers) {
    const targetKey = modelIdentityKey(targetId, keyOptions);
    if (targetKey === undefined) return undefined;
    const tier = uniqueMatch(
      candidates.filter((candidate) =>
        candidateKeys(candidate, keyOptions).has(targetKey),
      ),
    );
    if (tier.kind === 'match') return tier.candidate;
    if (tier.kind === 'ambiguous') return undefined;
  }
  return undefined;
}
