export function gitHubRateLimitMessage(state: {
  readonly kind: 'primary' | 'secondary';
  readonly retryAt: string;
  readonly retryAfterSeconds: number;
}): string {
  return state.kind === 'primary'
    ? `GitHub API rate limit reached. Requests will resume after ${new Date(state.retryAt).toLocaleTimeString()}.`
    : `GitHub is temporarily throttling API requests. Retrying in ${state.retryAfterSeconds}s.`;
}
