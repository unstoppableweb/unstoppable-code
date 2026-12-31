export const EXTERNAL_AGENTS_PATH = '/account/external-agents';

export function externalAgentPath(connectionId: string): string {
  return `${EXTERNAL_AGENTS_PATH}/${encodeURIComponent(connectionId)}`;
}

export function externalAgentConfirmationPath(pendingActionId: string): string {
  return `${EXTERNAL_AGENTS_PATH}/confirm/${encodeURIComponent(pendingActionId)}`;
}

export const EXTERNAL_AGENTS_LABEL = 'External agents';

export const DESKTOP_DOWNLOAD_PATH = '/download';

export const EXTERNAL_AGENTS_FROM_PARAM = 'from';
export const EXTERNAL_AGENTS_FROM_DESKTOP = 'desktop';

export function externalAgentsPathFromDesktop(path: string): string {
  const hashIndex = path.indexOf('#');
  const base = hashIndex === -1 ? path : path.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : path.slice(hashIndex);
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}${EXTERNAL_AGENTS_FROM_PARAM}=${EXTERNAL_AGENTS_FROM_DESKTOP}${fragment}`;
}
