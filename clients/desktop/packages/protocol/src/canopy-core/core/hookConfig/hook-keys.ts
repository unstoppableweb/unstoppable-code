const PROJECT_PREFIX = 'project:';
const WORKSPACE_ROOT_PREFIX = 'workspace-root:';
const WORKSPACE_REPO_PREFIX = 'workspace-repo:';

function isBareHookKey(key: string): boolean {
  return (
    !key.startsWith(PROJECT_PREFIX) &&
    !key.startsWith(WORKSPACE_ROOT_PREFIX) &&
    !key.startsWith(WORKSPACE_REPO_PREFIX)
  );
}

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

export function isHookKeyPaused(
  paused: ReadonlySet<string>,
  hookKey: string,
): boolean {
  if (paused.has(hookKey)) return true;
  const trigger = hookKeyTriggerName(hookKey);
  return trigger !== undefined && isBareHookKey(trigger) && paused.has(trigger);
}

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
