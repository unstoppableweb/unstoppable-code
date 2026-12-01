import { isUuid } from '@/lib/uuid';

const MAX_OBJECT_KEY_LENGTH = 512;
type SharedContainerObjectRoot = 'staged' | 'revisions';

export interface ParsedSharedContainerObjectKey {
  root: SharedContainerObjectRoot;
  containerAnchorKey: string;
  containerId: string;
  scopeId: string;
  artifactId: string;
}

export function parseSharedContainerObjectKey(
  key: string,
): ParsedSharedContainerObjectKey | null {
  if (
    key.length === 0 ||
    key.length > MAX_OBJECT_KEY_LENGTH ||
    key.startsWith('/') ||
    key.endsWith('/') ||
    key.includes('//') ||
    key.includes('..')
  ) {
    return null;
  }
  const [root, containerAnchorKey, containerId, scopeId, artifactId, extra] =
    key.split('/');
  if (
    extra !== undefined ||
    (root !== 'staged' && root !== 'revisions') ||
    !containerAnchorKey ||
    !containerId ||
    !scopeId ||
    !artifactId ||
    !(
      isUuid(containerAnchorKey) ||
      (containerAnchorKey.startsWith('personal:') &&
        isUuid(containerAnchorKey.slice('personal:'.length)))
    ) ||
    ![containerId, scopeId, artifactId].every(isUuid)
  ) {
    return null;
  }
  return { root, containerAnchorKey, containerId, scopeId, artifactId };
}

function compose(
  root: SharedContainerObjectRoot,
  containerAnchorKey: string,
  containerId: string,
  scopeId: string,
  artifactId: string,
): string {
  const key = `${root}/${containerAnchorKey.toLowerCase()}/${containerId.toLowerCase()}/${scopeId.toLowerCase()}/${artifactId.toLowerCase()}`;
  if (!parseSharedContainerObjectKey(key)) {
    throw new Error('Invalid shared-container object key components.');
  }
  return key;
}

export function composeStagedObjectKey(
  containerAnchorKey: string,
  containerId: string,
  stagingSessionId: string,
  artifactId: string,
): string {
  return compose(
    'staged',
    containerAnchorKey,
    containerId,
    stagingSessionId,
    artifactId,
  );
}

export function composeRevisionObjectKey(
  containerAnchorKey: string,
  containerId: string,
  revisionExternalId: string,
  artifactId: string,
): string {
  return compose(
    'revisions',
    containerAnchorKey,
    containerId,
    revisionExternalId,
    artifactId,
  );
}
