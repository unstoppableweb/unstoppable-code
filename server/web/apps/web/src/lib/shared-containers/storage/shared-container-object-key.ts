import { isUuid } from '@/lib/uuid';

const MAX_OBJECT_KEY_LENGTH = 512;
type SharedContainerObjectRoot = 'staged' | 'revisions';

interface ParsedSharedContainerObjectKey {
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
