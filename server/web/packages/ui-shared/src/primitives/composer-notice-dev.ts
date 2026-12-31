function isDevelopmentBuild(): boolean {
  try {
    return process.env.NODE_ENV !== 'production';
  } catch {
    return false;
  }
}

const warned = new Set<string>();

export function warnComposerNoticeOnce(key: string, message: string): void {
  if (warned.has(key) || !isDevelopmentBuild()) return;
  warned.add(key);
  // eslint-disable-next-line no-console -- a development-only diagnostic
  console.warn(`[composer notice] ${message}`);
}
