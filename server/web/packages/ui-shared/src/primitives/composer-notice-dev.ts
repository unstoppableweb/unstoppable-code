// Development-only diagnostics for the composer's one-notice slot. Not
// exported from the package barrels.

/**
 * Whether this is a development build. Bundlers replace
 * `process.env.NODE_ENV` statically; a browser build that doesn't has no
 * `process`, and counts as production.
 */
function isDevelopmentBuild(): boolean {
  try {
    return process.env.NODE_ENV !== 'production';
  } catch {
    return false;
  }
}

const warned = new Set<string>();

/** Warns once per `key`, in development builds only. */
export function warnComposerNoticeOnce(key: string, message: string): void {
  if (warned.has(key) || !isDevelopmentBuild()) return;
  warned.add(key);
  // eslint-disable-next-line no-console -- a development-only diagnostic
  console.warn(`[composer notice] ${message}`);
}
