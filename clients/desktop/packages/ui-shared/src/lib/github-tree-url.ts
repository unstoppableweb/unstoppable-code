export function isGitHubTreeUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://github.com/');
}
