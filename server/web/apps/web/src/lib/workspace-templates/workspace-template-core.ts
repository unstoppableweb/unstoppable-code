import { createHash } from 'node:crypto';
import {
  SHARED_WORKSPACE_TEMPLATE_READER_VERSION,
  SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER,
  serializeSharedWorkspaceTemplateForHash,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol';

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

export function hashWorkspaceTemplateDocument(
  document: SharedWorkspaceTemplateDocument,
): string {
  return createHash('sha256')
    .update(serializeSharedWorkspaceTemplateForHash(document), 'utf8')
    .digest('hex');
}

export function workspaceTemplateReaderVersion(request: Request): number {
  const value = request.headers.get(
    SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER,
  );
  if (value === null || !/^[1-9][0-9]{0,8}$/.test(value)) return 1;
  return Math.min(Number(value), SHARED_WORKSPACE_TEMPLATE_READER_VERSION);
}
