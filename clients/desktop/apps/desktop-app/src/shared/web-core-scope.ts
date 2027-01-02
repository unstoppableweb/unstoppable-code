import {
  WEB_CORE_AUTHORITY_ID,
  parseAuthorityQualifiedId,
} from '@canopy/protocol/authority-qualified-id';

export function webCoreScopeId(localId: string): string {
  return `${WEB_CORE_AUTHORITY_ID}:${localId}`;
}

export function webCoreLocalId(scopeId: string): string | null {
  const parsed = parseAuthorityQualifiedId(scopeId);
  return parsed?.authority.kind === 'web-core' ? parsed.localId : null;
}

export function isWebCoreTarget(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  return (
    webCoreLocalId(scope.projectId) !== null ||
    webCoreLocalId(scope.worktreeId) !== null
  );
}
