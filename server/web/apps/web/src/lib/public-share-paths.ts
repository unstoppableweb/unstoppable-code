/**
 * Browser-safe path constants for the public share Marketplace.
 *
 * Kept apart from `public-share-directory.ts`, which imports Prisma: a client
 * component that needs only the path must not pull the server module (and its
 * Node-only transitive dependencies) into the browser bundle.
 */
export const PUBLIC_SHARE_DIRECTORY_PATH = '/portal/plugins/marketplace';
export const PUBLIC_SHARE_CATEGORY_PAGE_SIZE = 12;
