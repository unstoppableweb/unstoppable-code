const MAX_PARAM_LENGTH = 512;
const PROJECT_PIPELINE_ID_PREFIX = 'project--';
const SAFE_PIPELINE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function decodeRemoteControlCatalogParam(rawValue: string): string {
  if (!rawValue.includes('%')) {
    return rawValue;
  }
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

export function validateRemoteControlCatalogParam(
  rawValue: string,
  options?: { allowNamespace?: boolean },
): string | null {
  const value = decodeRemoteControlCatalogParam(rawValue);
  if (value.length === 0 || value.length > MAX_PARAM_LENGTH) {
    return null;
  }
  if (value.includes('\0') || value.includes('\\')) {
    return null;
  }
  if (!options?.allowNamespace && value.includes('/')) {
    return null;
  }
  const segments = value.split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    return null;
  }
  return value;
}

export function validateRemoteControlPipelineIdParam(
  rawValue: string,
): string | null {
  const value = decodeRemoteControlCatalogParam(rawValue);
  if (!value.startsWith(PROJECT_PIPELINE_ID_PREFIX)) {
    return SAFE_PIPELINE_ID_RE.test(value) ? value : null;
  }

  const relativePath = value.slice(PROJECT_PIPELINE_ID_PREFIX.length);
  if (
    relativePath.length === 0 ||
    relativePath.length > MAX_PARAM_LENGTH ||
    !/\.ya?ml$/i.test(relativePath) ||
    relativePath.includes('\\') ||
    relativePath.includes('\0')
  ) {
    return null;
  }
  const segments = relativePath.split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    return null;
  }
  return value;
}
