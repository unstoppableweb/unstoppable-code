/**
 * The browser build of `#landing-app-snapshot` (apps/web/package.json
 * `imports`): empty, so the hero's still picture, which the server already
 * sent in the HTML, is never part of a client chunk. The server build
 * resolves the same import to `./generated/snapshot.generated.ts`.
 * `./still-markup.ts` loads that module on its own when a page is drawn on
 * the client.
 */
export const SNAPSHOT_DOCUMENT_CSS = '';
export const SNAPSHOT_SHADOW_HTML = '';
