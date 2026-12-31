import type { OllamaConnectionFailureReason, OllamaModelEntry } from './host';
import type {
  PreferencesData,
  TaskModelChoices,
} from '@canopy/protocol/preferences';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';

export const OLLAMA_MODEL_PREFIX = 'ollama-';
export const REQUIRED_OLLAMA_CAPABILITIES = ['completion', 'tools'] as const;
export const MINIMUM_OLLAMA_SERVER_VERSION = '0.14.0';
export const MINIMUM_OLLAMA_RESPONSES_VERSION = '0.13.3';
export const OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE =
  'ollama_server_unavailable' as const;
export const OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME =
  'OllamaServerUnavailableError' as const;

export function toOllamaModelId(rawModelId: string): string {
  return `${OLLAMA_MODEL_PREFIX}${rawModelId}`;
}

const OLLAMA_TASK_MODEL_USAGE_LABELS = [
  ['smallTasks', 'Settings → Models → Small tasks model'],
  ['gitWriting', 'Settings → Models → Git writing'],
  ['memory', 'Settings → Models → Memory'],
  ['orchestrator', `Settings → Models → ${ORCHESTRATOR_LABEL}`],
] as const satisfies ReadonlyArray<readonly [keyof TaskModelChoices, string]>;

export function ollamaModelPreferenceUsages(
  preferences: Pick<
    PreferencesData,
    'defaultWorktreeModelByProvider' | 'taskModels'
  >,
  rawModelName: string,
): string[] {
  const modelId = toOllamaModelId(rawModelName);
  const defaultUsages =
    preferences.defaultWorktreeModelByProvider.ollama?.model === modelId
      ? ['Settings → Models → Default model']
      : [];
  const taskUsages = OLLAMA_TASK_MODEL_USAGE_LABELS.flatMap(([choice, label]) =>
    preferences.taskModels[choice] === modelId ? [label] : [],
  );
  return [...defaultUsages, ...taskUsages];
}

export function isSupportedOllamaModelEntry(entry: OllamaModelEntry): boolean {
  const capabilities = entry.show?.capabilities;
  if (!capabilities || capabilities.length === 0) return false;
  const capabilitySet = new Set(capabilities);
  return REQUIRED_OLLAMA_CAPABILITIES.every((capability) =>
    capabilitySet.has(capability),
  );
}

function isOllamaVersionAtLeast(
  version: string,
  minimumVersion: string,
): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  const minimumMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(minimumVersion);
  if (!match || !minimumMatch) return true;
  for (let index = 1; index <= 3; index += 1) {
    const current = Number(match[index]);
    const minimum = Number(minimumMatch[index]);
    if (current !== minimum) return current > minimum;
  }
  return true;
}

export function isOllamaServerVersionCompatible(version: string): boolean {
  return isOllamaVersionAtLeast(version, MINIMUM_OLLAMA_SERVER_VERSION);
}

export function isOllamaResponsesVersionCompatible(version: string): boolean {
  return isOllamaVersionAtLeast(version, MINIMUM_OLLAMA_RESPONSES_VERSION);
}

export function classifyConnectionFailure(
  error: unknown,
  signal?: AbortSignal,
): OllamaConnectionFailureReason {
  const value: unknown = signal?.aborted ? signal.reason : error;
  const name: unknown =
    typeof value === 'object' && value !== null && 'name' in value
      ? value.name
      : undefined;
  const code: unknown =
    typeof value === 'object' && value !== null && 'code' in value
      ? value.code
      : undefined;
  if (name === 'TimeoutError' || code === 'ETIMEDOUT') return 'timeout';
  if (signal?.aborted || name === 'AbortError') return 'cancelled';
  if (name === 'SignInWorkerUnavailableError') return 'runtime_unavailable';
  if (code === 'ENOENT') return 'runtime_unavailable';
  if (code === 'EACCES' || code === 'EPERM' || code === 'ENOSPC')
    return 'storage';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ENOTFOUND')
    return 'network';
  const message = error instanceof Error ? error.message : '';
  if (/timed? out|expired/i.test(message)) return 'timeout';
  if (/cancelled|canceled|aborted/i.test(message)) return 'cancelled';
  if (/store|storage|credential.*sav/i.test(message)) return 'storage';
  if (
    /network|check your connection|reach the|fetch failed|couldn't connect/i.test(
      message,
    )
  )
    return 'network';
  if (/runtime|install|download|unavailable|not supported/i.test(message))
    return 'runtime_unavailable';
  if (
    /sign.in|log.?in|authenticat|declined|access|credential|401|403/i.test(
      message,
    )
  )
    return 'authentication';
  return 'other';
}
