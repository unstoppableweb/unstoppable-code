import { AI_GATEWAY_MODEL_CATALOG_VERSION } from '@canopy/protocol/ai-gateway-models';

/**
 * Every catalog wire version that has ever shipped, as an explicit growing
 * union. Deliberately NOT `1 | typeof AI_GATEWAY_MODEL_CATALOG_VERSION`: that
 * form can only ever hold two members, so on the next bump it becomes `1 | 3`
 * and the edit it steers you toward is replacing 2 rather than adding 3 —
 * silently dropping a shipped client. Adding a version means widening this
 * union, appending to the list below, and adding a frozen serializer in
 * `catalog-service.ts` (which the mapped type there makes mandatory).
 */
export type AiGatewayModelCatalogVersion =
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11;

/**
 * Every wire shape this service can still serve, oldest first.
 *
 * These are deliberately hard-coded literals rather than anything derived from
 * `AI_GATEWAY_MODEL_CATALOG_VERSION`. A derived list would silently *drop* the
 * previous shape on the next bump — `[1, CURRENT]` becomes `[1, 3]`, a shipped
 * client asking for 2 negotiates down to 1, its parser rejects that body, and
 * the install falls back to package-only models. That is the precise failure
 * this module exists to prevent, so removing a version has to be a deliberate
 * edit here.
 *
 * Where each part is enforced: `assertCurrentVersionIsSupported` below is a
 * compile-time check on the *union* only, and the serializer map in
 * `catalog-service.ts` is a compile-time check that every union member can be
 * serialized. This array is covered at runtime by the `catalog-version.test.ts`
 * cases, which assert it contains the current constant and every version that
 * has ever shipped. Widening the union and adding a serializer but forgetting
 * to append here compiles, and those tests are what fail.
 *
 * Only remove a version once no supported client still requests it.
 */
export const AI_GATEWAY_MODEL_CATALOG_SUPPORTED_VERSIONS: readonly AiGatewayModelCatalogVersion[] =
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

/**
 * The first catalog version whose clients accept any registry family key.
 * Families created after v8 default to it so older clients never receive a
 * family they would reject.
 */
export const AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION = 8;

/**
 * The families every shipped client already knows. Only these may be served
 * below catalog version 8; the registry migration's CHECK constraint mirrors
 * this list.
 */
export const AI_GATEWAY_LEGACY_MODEL_FAMILY_KEYS: ReadonlySet<string> = new Set(
  ['anthropic', 'openai', 'deepseek', 'moonshot', 'minimax', 'zai'],
);

/** Describes why a family cannot use a minimum catalog version, if it cannot. */
export function aiGatewayFamilyCatalogVersionViolation(
  key: string,
  minimumClientCatalogVersion: number,
): string | undefined {
  if (
    AI_GATEWAY_LEGACY_MODEL_FAMILY_KEYS.has(key) ||
    minimumClientCatalogVersion >= AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION
  ) {
    return undefined;
  }
  return `Family "${key}" needs minimumClientCatalogVersion ${AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION} or higher; clients before catalog version ${AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION} reject families they do not know`;
}

// Compile-time guard: the current wire version must be a member of the union
// above. Bumping AI_GATEWAY_MODEL_CATALOG_VERSION without widening
// `AiGatewayModelCatalogVersion` (and appending to the list) fails here, and
// widening the union in turn forces a frozen serializer in catalog-service.ts.
const assertCurrentVersionIsSupported: typeof AI_GATEWAY_MODEL_CATALOG_VERSION extends AiGatewayModelCatalogVersion
  ? true
  : never = true;
void assertCurrentVersionIsSupported;

const SUPPORTED_VERSIONS_DESCENDING: AiGatewayModelCatalogVersion[] = [
  ...AI_GATEWAY_MODEL_CATALOG_SUPPORTED_VERSIONS,
].sort((left, right): number => right - left);

/**
 * Resolve the wire version to serve for a client-supplied `catalogVersion`.
 *
 * Returns the highest supported shape that is not newer than the client asked
 * for, so a client pinned to an older shape keeps receiving a body it can
 * parse after this service starts serving a newer one. Matching the current
 * constant exactly would instead break the previous client generation on every
 * bump: a shipped v2 client asking for 2 once the constant is 3 would silently
 * receive v1, reject it, and fall back to package-only models.
 *
 * An absent, non-numeric, or below-range value falls back to version 1, the
 * shape every pre-negotiation client expects.
 */
export function negotiateAiGatewayModelCatalogVersion(
  requested: string | null | undefined,
): AiGatewayModelCatalogVersion {
  if (requested === null || requested === undefined) {
    return 1;
  }
  const trimmed = requested.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 1;
  }
  // The digits-only guard above means this is always a finite, non-negative
  // number. An oversized value loses integer precision but still compares as
  // "newer than everything we serve", which is the honest answer for it — the
  // same one `999` gets.
  const parsed = Number.parseInt(trimmed, 10);
  if (Number.isNaN(parsed)) {
    return 1;
  }
  for (const candidate of SUPPORTED_VERSIONS_DESCENDING) {
    if (candidate <= parsed) {
      return candidate;
    }
  }
  return 1;
}
