import type { CloudSessionFileLinkResolution } from '@canopy/protocol/cloud-session';
import { fetchBackendUrl } from '@/lib/backend-api/base';

/** Matches the route's bound; longer hrefs are never workspace files. */
const MAX_FILE_LINK_HREF_LENGTH = 4096;

function isFileLinkResolution(
  value: unknown,
): value is CloudSessionFileLinkResolution {
  if (typeof value !== 'object' || value === null) return false;
  const relativePath: unknown = Reflect.get(value, 'relativePath');
  return (
    relativePath === null ||
    (typeof relativePath === 'string' && relativePath.length > 0)
  );
}

/**
 * Resolve an agent-authored link against a cloud chat's session workspace
 * (CAN-3172). Returns the canonical workspace-relative path of an existing
 * file, or `null` when the target is outside the workspace or missing.
 * Transport and protocol failures reject so the transcript link remains
 * retryable. The server does the classification so no host path ever needs to
 * reach the browser.
 */
export async function resolveCloudFileLink(args: {
  readonly chatId: string;
  readonly href: string;
  readonly signal?: AbortSignal;
}): Promise<string | null> {
  if (args.href.length === 0 || args.href.length > MAX_FILE_LINK_HREF_LENGTH) {
    return null;
  }
  const query = new URLSearchParams({ href: args.href });
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(args.chatId)}/files/resolve?${query.toString()}`,
    { method: 'GET', signal: args.signal },
  );
  if (!response.ok) {
    throw new Error(
      `Unable to resolve cloud file link (status ${response.status}).`,
    );
  }
  const body: unknown = await response.json().catch(() => null);
  if (!isFileLinkResolution(body)) {
    throw new Error('Unable to resolve cloud file link: invalid response.');
  }
  return body.relativePath;
}
