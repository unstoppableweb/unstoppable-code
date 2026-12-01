import { workspaceTemplateSharePath } from '@canopy/protocol';

/**
 * The resume route's contract, in one place because three surfaces speak it:
 * the lander CTA writes the link, the resume route reads the pin back, and the
 * lander reads the "this changed under you" marker the resume route sets.
 *
 * The route deliberately lives one segment BELOW the lander
 * (`/portal/plugins/project-templates/<id>/install`). `isPublicMarketplacePath`
 * admits exact list and detail shapes only, so a nested path is not a public
 * path and the proxy bounces an anonymous visitor to
 * `/login?callbackURL=<pathname + search>` on its own — which is the entire
 * mechanism that carries the install across sign-in. Making this route public,
 * or flattening it into a query param on the lander, silently breaks the flow.
 */

/**
 * Pins the content hash the visitor actually reviewed on the lander, so the
 * install that runs after sign-in is checked against what they read rather than
 * whatever the page happens to hold by then. Short because it rides through a
 * URL-encoded `callbackURL` inside another URL.
 */
export const INSTALL_RESUME_HASH_PARAM = 'h';

/**
 * Marks a lander render that follows an install rejected for a stale hash. The
 * lander turns it into a visible notice: the alternative is bouncing the
 * visitor back to a page that looks exactly like the one they left.
 */
export const INSTALL_CONTENT_CHANGED_PARAM = 'changed';

/** `/portal/plugins/project-templates/<shareId>/install?h=<contentHash>`. */
export function workspaceTemplateInstallResumePath(
  shareId: string,
  contentHash: string,
): string {
  const query = new URLSearchParams({
    [INSTALL_RESUME_HASH_PARAM]: contentHash,
  });
  return `${workspaceTemplateSharePath(shareId)}/install?${query.toString()}`;
}
