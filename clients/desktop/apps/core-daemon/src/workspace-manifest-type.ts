import { normalizeWorkspaceType } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';

export function workspaceManifestType(
  document: Record<string, unknown>,
): unknown {
  if (Object.prototype.hasOwnProperty.call(document, 'type'))
    return document.type;
  if (
    'type' in document ||
    Object.prototype.hasOwnProperty.call(document, '__proto__')
  )
    return undefined;
  return normalizeWorkspaceType(document);
}
