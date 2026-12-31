export function sanitizeRemoteUrl(remoteUrl: string | null): string | null {
  const trimmed = remoteUrl?.trim();
  if (!trimmed) {
    return null;
  }

  if (/^(?:\/|~\/|[a-zA-Z]:|\\\\)/.test(trimmed)) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol === 'file:') {
      return null;
    }
    if (!url.hostname) {
      return null;
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    if (isScpStyleRemote(trimmed)) {
      return sanitizeScpStyleRemote(trimmed);
    }
    return null;
  }
}

function isScpStyleRemote(value: string): boolean {
  return !value.includes('://') && /^[^:@/\s]+@[^:/\s]+:[^?#\s]+$/.test(value);
}

function sanitizeScpStyleRemote(value: string): string | null {
  const [user] = value.split('@', 1);
  return user === 'git' ? value : null;
}
