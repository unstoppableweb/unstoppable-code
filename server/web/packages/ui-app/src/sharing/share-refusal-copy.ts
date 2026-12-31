import {
  getAppErrorDefinition,
  toAppError,
  type AppErrorCode,
} from '@canopy/protocol/app-errors';

export const CONTEXT_MISMATCH_REFUSAL_SENTENCE =
  'Switch to the organization that owns this share, then try again.';

const REFUSAL_SENTENCES: ReadonlyMap<string, string> = new Map([
  ['unsupported-target', "This share can't be moved to that destination."],
  ['context-mismatch', CONTEXT_MISMATCH_REFUSAL_SENTENCE],
  ['access-removed', 'You no longer have access to this share.'],
  ['unknown-provenance', "This share's owner couldn't be confirmed."],
  ['missing-dependency', "A dependency of this share isn't available."],
  [
    'plugin-catalog-newer',
    'The plugin catalog was written by a newer version of the app. Update the app, then try again.',
  ],
  ['plugin-catalog-damaged', 'The plugin catalog is damaged.'],
]);

const IPC_INVOKE_WRAPPER = /^error invoking remote method '[^']*':\s*/i;
const ERROR_CLASS_PREFIX = /^(?:error|[a-z][a-z0-9_]*error):\s*/i;
const REFUSAL =
  /^(?:resource|workflow|pipeline|skill|agent|automation|collection|plugin) unavailable \(([a-z-]+)\)\.?$/i;

function readMessage(error: unknown): string | null {
  if (typeof error === 'string') return error;
  try {
    if (typeof error === 'object' && error !== null && 'message' in error) {
      const { message } = error;
      return typeof message === 'string' ? message : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function resourceContextRefusalMessage(error: unknown): string | null {
  const raw = readMessage(error);
  if (raw === null) return null;
  let message = raw.trim();
  const unwrap = (value: string): string =>
    value.replace(IPC_INVOKE_WRAPPER, '').replace(ERROR_CLASS_PREFIX, '');
  for (let next = unwrap(message); next !== message;) {
    message = next;
    next = unwrap(message);
  }
  const reason = REFUSAL.exec(message.trim())?.[1]?.toLowerCase();
  if (reason === undefined) return null;
  return REFUSAL_SENTENCES.get(reason) ?? null;
}

const SHARE_INSTALL_REFUSAL_CODES: ReadonlySet<AppErrorCode> = new Set([
  'external.shared_plugin_version_unavailable',
]);

export function shareInstallRefusalMessage(error: unknown): string | null {
  const appError = toAppError(error);
  if (appError === undefined || !SHARE_INSTALL_REFUSAL_CODES.has(appError.code))
    return null;
  const { title, description } = getAppErrorDefinition(appError.code).copy;
  return description ? `${title} ${description}` : title;
}
