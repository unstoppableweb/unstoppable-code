import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';

interface Target {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export async function markSessionAfterPluginSave<
  Result extends { readonly outcome?: string } | null,
>(
  { projectId, worktreeId, chatId }: Target,
  save: () => Promise<Result>,
): Promise<Result> {
  const { hasAgentSessionRuntime, markSessionForNextTurnRecreation } =
    await import('@canopy/core-runtime/node/agent/session');
  const mark = (): void => {
    if (hasAgentSessionRuntime())
      markSessionForNextTurnRecreation(
        projectId,
        worktreeId,
        chatId,
        'plugins',
      );
  };
  try {
    const result = await save();
    if (result?.outcome === 'applied' || result?.outcome === 'already_applied')
      mark();
    return result;
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError || !refusedTyped(error))
      mark();
    throw error;
  }
}

function refusedTyped(error: unknown): boolean {
  const payload: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'payload')
      : undefined;
  const kind: unknown =
    typeof payload === 'object' && payload !== null
      ? Reflect.get(payload, 'kind')
      : undefined;
  return (
    typeof kind === 'string' &&
    kind !== 'unavailable' &&
    kind !== 'deadline_exceeded' &&
    kind !== 'cancelled' &&
    kind !== 'internal'
  );
}

const PLUGIN_FIELDS = [
  'pluginSelections',
  'disabledGlobalPluginSelections',
  'deferredToolsAllowed',
] as const;

export function savesSessionPlugins(patch: object): boolean {
  return PLUGIN_FIELDS.some((field) => Reflect.get(patch, field) !== undefined);
}
