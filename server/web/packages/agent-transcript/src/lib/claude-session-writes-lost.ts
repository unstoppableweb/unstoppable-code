export function claudeSessionWritesLostMessage(
  data: Record<string, unknown>,
): string {
  const lost = Array.isArray(data.lost) ? data.lost : [];
  const history = lost.includes('transcript');
  const settings = lost.includes('global_config');
  const what =
    history && settings
      ? "part of Claude's session history and settings changes"
      : settings
        ? "Claude's settings changes from this session"
        : "part of Claude's session history";
  const cause =
    data.error_code === 'ENOSPC'
      ? ' because the disk is full'
      : data.error_code === 'EDQUOT'
        ? ' because the disk quota is used up'
        : '';
  const space =
    data.error_code === 'ENOSPC'
      ? 'Free up disk space'
      : data.error_code === 'EDQUOT'
        ? 'Free up space or ask for a larger quota'
        : '';
  const memory =
    settings && !history
      ? ''
      : 'if this chat continues, Claude may not remember all of the earlier conversation';
  const next = [space, memory].filter(Boolean).join('; ');
  const sentence = next ? ` ${next[0].toUpperCase()}${next.slice(1)}.` : '';
  return `Couldn't save ${what}${cause}.${sentence}`;
}
