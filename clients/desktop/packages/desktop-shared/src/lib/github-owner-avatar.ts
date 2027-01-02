export function getGitHubRemoteOwner(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const scpMatch = trimmed.match(
    /^(?:[^@/\s]+@)?github\.com:([^/\s]+)\/[^/\s]+(?:\.git)?$/i,
  );
  const urlMatch = trimmed.match(
    /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com\/([^/\s]+)\/[^/\s]+(?:\.git)?(?:[/?#].*)?$/i,
  );
  const owner = (scpMatch?.[1] ?? urlMatch?.[1])?.trim();
  return owner && /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(owner) ? owner : null;
}

export function getGitHubOwnerAvatarUrl(
  remoteUrl: string,
  size = 32,
): string | null {
  const owner = getGitHubRemoteOwner(remoteUrl);
  return owner
    ? `https://github.com/${encodeURIComponent(owner)}.png?size=${String(size)}`
    : null;
}
