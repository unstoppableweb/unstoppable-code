/**
 * The two public legal routes, in one place.
 *
 * They are linked from surfaces with very different chrome — the marketing
 * `SiteFooter`, and the chromeless guest chat entry, which states the same
 * agreement as a single sentence rather than a nav row. Only the paths are
 * genuinely shared; the labels are not, because "Terms of Service" reads as a
 * nav item and "Terms" reads as part of a sentence. Sharing the hrefs alone
 * keeps a route rename from silently leaving one surface pointing at a 404.
 */
export const LEGAL_ROUTES = {
  terms: '/terms',
  privacy: '/privacy',
} as const;
