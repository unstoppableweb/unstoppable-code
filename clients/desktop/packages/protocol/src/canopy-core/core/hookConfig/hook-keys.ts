/**
 * Hook keys name one hook of a worktree at its scope: `project:<trigger>`,
 * `workspace-root:<trigger>` or `workspace-repo:<repoId>:<trigger>`. A paused
 * key may also be a bare trigger name, which older writers stored as given
 * (CAN-10338): it stands for every hook of the worktree with that trigger.
 */

const PROJECT_PREFIX = 'project:';
const WORKSPACE_ROOT_PREFIX = 'workspace-root:';
const WORKSPACE_REPO_PREFIX = 'workspace-repo:';

/** Whether a key is a bare trigger name rather than a scoped hook key. */
function isBareHookKey(key: string): boolean {
  return (
    !key.startsWith(PROJECT_PREFIX) &&
    !key.startsWith(WORKSPACE_ROOT_PREFIX) &&
    !key.startsWith(WORKSPACE_REPO_PREFIX)
  );
}

/** The trigger name of a scoped hook key; undefined for any other string. */
function hookKeyTriggerName(key: string): string | undefined {
  let trigger: string | undefined;
  if (key.startsWith(PROJECT_PREFIX)) {
    trigger = key.slice(PROJECT_PREFIX.length);
  } else if (key.startsWith(WORKSPACE_ROOT_PREFIX)) {
    trigger = key.slice(WORKSPACE_ROOT_PREFIX.length);
  } else if (key.startsWith(WORKSPACE_REPO_PREFIX)) {
    const rest = key.slice(WORKSPACE_REPO_PREFIX.length);
    const separator = rest.indexOf(':');
    if (separator > 0) trigger = rest.slice(separator + 1);
  }
  return trigger ? trigger : undefined;
}

/**
 * Whether a hook is paused: its key is stored, or its trigger name is stored
 * as a bare key.
 */
export function isHookKeyPaused(
  paused: ReadonlySet<string>,
  hookKey: string,
): boolean {
  if (paused.has(hookKey)) return true;
  const trigger = hookKeyTriggerName(hookKey);
  return trigger !== undefined && isBareHookKey(trigger) && paused.has(trigger);
}

/**
 * The configured hook keys one key stands for: itself when configured, or
 * every configured key with its trigger when it is a bare trigger name.
 * Undefined when it matches no configured hook.
 */
export function resolveHookKey(
  key: string,
  configuredHookKeys: readonly string[],
): string[] | undefined {
  if (configuredHookKeys.includes(key)) return [key];
  if (!isBareHookKey(key)) return undefined;
  const matches = configuredHookKeys.filter(
    (configured) => hookKeyTriggerName(configured) === key,
  );
  return matches.length > 0 ? matches : undefined;
}

/**
 * A stored paused set with each bare trigger name replaced by the configured
 * keys it stands for. A key that matches no configured hook is kept as is,
 * so a hook that comes back is paused again. Unique and sorted.
 */
export function resolvePausedHookKeys(
  stored: readonly string[],
  configuredHookKeys: readonly string[],
): string[] {
  return Array.from(
    new Set(
      stored.flatMap((key) => resolveHookKey(key, configuredHookKeys) ?? [key]),
    ),
  ).sort();
}
