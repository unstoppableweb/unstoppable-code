/**
 * Route-param validation for the portal plugin detail route
 * (`/portal/plugins/marketplace/[marketplaceId]/[plugin]`, PR 5 of
 * docs/planning/2026-08-27-portal-plugins-section/design.md).
 *
 * Next's App Router supplies dynamic params as the RAW, still
 * percent-encoded URL segment — verified empirically against Next 16.1.6 in
 * both `next dev` and `next start`: `%3A`, `%20`, `%2F`, and multi-byte
 * escapes ALL arrive undecoded. (Earlier revisions of this module assumed
 * the router decoded everything except `%2F`; that assumption is what broke
 * every real skill detail link, since real skill source ids contain colons
 * that arrived as literal `%3A` and were forwarded to the desktop
 * un-decoded.) Values are therefore percent-decoded here BEFORE the rules
 * run, with a raw fallback for values that are not valid percent-encodings
 * (so an already-decoded literal `%` survives). Decoding happens before
 * validation on purpose: an encoded traversal (`%2E%2E`, `%5C`, `%00`,
 * or a `%2F` smuggled into a slash-rejecting param) is revealed and
 * rejected instead of being forwarded as a literal. Mirrors the PR-3
 * desktop command vocabulary (`requirePlainId` in the desktop
 * `plugin-catalog-service`): non-empty, at most 512 characters, no NUL —
 * plus route-level hardening against path-shaped values before they reach a
 * command payload: no backslashes, and no empty/`.`/`..` segments.
 *
 * Marketplace ids legitimately contain one namespace slash (`builtin/app`,
 * `curated/cloud`, github `owner/repo`), so `allowNamespace` keeps interior
 * `/` for that param while plugin names reject `/` outright.
 */

const MAX_PARAM_LENGTH = 512;
const PROJECT_PIPELINE_ID_PREFIX = 'project--';
const SAFE_PIPELINE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Percent-decode a raw route-param value. Falls back to the raw value when
 * it is not a valid percent-encoding (e.g. a literal `%` in an
 * already-decoded value), so decoding is safe to apply unconditionally.
 */
export function decodeRemoteControlCatalogParam(rawValue: string): string {
  if (!rawValue.includes('%')) {
    return rawValue;
  }
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

export function validateRemoteControlCatalogParam(
  rawValue: string,
  options?: { allowNamespace?: boolean },
): string | null {
  // See the module doc: the router delivers params still percent-encoded.
  const value = decodeRemoteControlCatalogParam(rawValue);
  if (value.length === 0 || value.length > MAX_PARAM_LENGTH) {
    return null;
  }
  if (value.includes('\0') || value.includes('\\')) {
    return null;
  }
  if (!options?.allowNamespace && value.includes('/')) {
    return null;
  }
  const segments = value.split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    return null;
  }
  return value;
}

/** Mirrors the pipeline ids emitted by desktop pipeline discovery/listing. */
export function validateRemoteControlPipelineIdParam(
  rawValue: string,
): string | null {
  const value = decodeRemoteControlCatalogParam(rawValue);
  if (!value.startsWith(PROJECT_PIPELINE_ID_PREFIX)) {
    return SAFE_PIPELINE_ID_RE.test(value) ? value : null;
  }

  const relativePath = value.slice(PROJECT_PIPELINE_ID_PREFIX.length);
  if (
    relativePath.length === 0 ||
    relativePath.length > MAX_PARAM_LENGTH ||
    !/\.ya?ml$/i.test(relativePath) ||
    relativePath.includes('\\') ||
    relativePath.includes('\0')
  ) {
    return null;
  }
  const segments = relativePath.split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    return null;
  }
  return value;
}
