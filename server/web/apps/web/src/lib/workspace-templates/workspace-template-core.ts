/**
 * @file
 *
 * The error type and pin hash every Blueprint caller needs, with no Prisma,
 * Next, or brand-runtime dependency of their own.
 *
 * Split out of `workspace-template-service.ts` (CAN-2964) because the curated
 * Blueprint seed runs as a plain `tsx` process inside the migration image,
 * which holds no Next build and no generated `.cache/brand`. Importing the
 * service for these two symbols dragged in the cloud, skill, and share
 * analytics layers, and through them the brand runtime, so the seed died on a
 * module that only exists after a build. Keep this file a leaf: `@canopy/protocol`
 * and Node built-ins only.
 */
import { createHash } from 'node:crypto';
import {
  serializeSharedWorkspaceTemplateForHash,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol';

/**
 * Machine-readable discriminant for the failures a caller has to branch on.
 *
 * `status` alone is not enough: install throws 409 for three different things
 * (the reviewed content hash no longer matches, a concurrent install holds the
 * claim, and a claim that went stale mid-finalize). Only the first means "go
 * re-read this before installing it", so only the first is coded.
 */
export type WorkspaceTemplateServiceErrorCode = 'content-changed';

export class WorkspaceTemplateServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: WorkspaceTemplateServiceErrorCode,
  ) {
    super(message);
    this.name = 'WorkspaceTemplateServiceError';
  }
}

/**
 * Canonical pin hash for a template document. Exported so the settings
 * dialog's freshness check can rebuild the document server-side and compare
 * against the stored pin — the client never recomputes this.
 */
export function hashWorkspaceTemplateDocument(
  document: SharedWorkspaceTemplateDocument,
): string {
  return createHash('sha256')
    .update(serializeSharedWorkspaceTemplateForHash(document), 'utf8')
    .digest('hex');
}
