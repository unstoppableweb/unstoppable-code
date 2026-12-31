export const RENDERER_SCHEME = 'app-renderer';

export const RENDERER_SCHEME_HOST = 'bundle';

export const RENDERER_SCHEME_ORIGIN = `${RENDERER_SCHEME}://${RENDERER_SCHEME_HOST}`;

export function isRendererSchemeUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.protocol === `${RENDERER_SCHEME}:` &&
    parsed.hostname === RENDERER_SCHEME_HOST &&
    parsed.port === '' &&
    parsed.username === '' &&
    parsed.password === ''
  );
}
