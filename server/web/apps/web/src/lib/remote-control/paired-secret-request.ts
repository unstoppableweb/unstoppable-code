import type { SecretRequestPromptItem } from '@canopy/ui-shared/components/chat/SecretRequestPrompt';
import type {
  RemoteControlAskUserQuestion,
  RemoteControlSecretRequest,
} from '@canopy/protocol/remote-control/shell';

export interface PairedSecretRequest {
  readonly agentName: string;
  readonly reason: string;
  readonly accessMode: 'ask' | 'full';
  readonly storage: 'encrypted' | 'session';
  readonly items: readonly SecretRequestPromptItem[];
}

const NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function kindOf(value: unknown): SecretRequestPromptItem['kind'] {
  return value === 'password' || value === 'token' || value === 'multiline'
    ? value
    : undefined;
}

function hintOf(value: unknown): SecretRequestPromptItem['hint'] {
  if (typeof value !== 'object' || value === null) return undefined;
  const prefix = text(Reflect.get(value, 'prefix'), 64);
  const minLength: unknown = Reflect.get(value, 'minLength');
  return {
    ...(prefix === undefined ? {} : { prefix }),
    ...(typeof minLength === 'number' &&
    Number.isInteger(minLength) &&
    minLength > 0
      ? { minLength }
      : {}),
  };
}

function itemOf(value: unknown): SecretRequestPromptItem | null {
  if (typeof value !== 'object' || value === null) return null;
  const name: unknown = Reflect.get(value, 'name');
  if (typeof name !== 'string' || !NAME.test(name)) return null;
  const label = text(Reflect.get(value, 'label'), 200);
  const description = text(Reflect.get(value, 'description'), 500);
  const kind = kindOf(Reflect.get(value, 'kind'));
  const hint = hintOf(Reflect.get(value, 'hint'));
  return {
    name,
    ...(label === undefined ? {} : { label }),
    ...(description === undefined ? {} : { description }),
    ...(kind === undefined ? {} : { kind }),
    ...(Reflect.get(value, 'required') === false ? { required: false } : {}),
    ...(Reflect.get(value, 'held') === true ? { held: true } : {}),
    ...(hint === undefined ? {} : { hint }),
  };
}

export function parseRemoteControlSecretRequest(
  raw: unknown,
): RemoteControlSecretRequest {
  const unreadable: RemoteControlSecretRequest = {
    reason: '',
    agentName: '',
    accessMode: 'ask',
    storage: 'encrypted',
    secrets: [],
  };
  if (typeof raw !== 'object' || raw === null) return unreadable;
  const reason = text(Reflect.get(raw, 'reason'), 2000);
  const agentName = text(Reflect.get(raw, 'agentName'), 120);
  const secrets: unknown = Reflect.get(raw, 'secrets');
  if (reason === undefined || agentName === undefined || agentName === '')
    return unreadable;
  if (!Array.isArray(secrets) || secrets.length === 0 || secrets.length > 10)
    return unreadable;
  const items: SecretRequestPromptItem[] = [];
  for (const entry of secrets) {
    const item = itemOf(entry);
    if (item === null) return unreadable;
    items.push(item);
  }
  const accessMode: unknown = Reflect.get(raw, 'accessMode');
  return {
    reason,
    agentName,
    accessMode:
      accessMode === 'full' || accessMode === 'cloud' ? accessMode : 'ask',
    storage:
      Reflect.get(raw, 'storage') === 'session' ? 'session' : 'encrypted',
    secrets: items,
  };
}

export function pairedSecretRequestOf(
  questions: readonly RemoteControlAskUserQuestion[],
): PairedSecretRequest | 'invalid' | null {
  const raw: unknown = questions[0]?.secretRequest;
  if (raw === undefined) return null;
  const request = parseRemoteControlSecretRequest(raw);
  if (request.secrets.length === 0) return 'invalid';
  return {
    agentName: request.agentName,
    reason: request.reason,
    accessMode: request.accessMode === 'full' ? 'full' : 'ask',
    storage: request.storage,
    items: request.secrets,
  };
}

export function isPairedSecretUnsupported(error: unknown): boolean {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'host_unsupported' || code === 'remote_unknown_method';
}

export function pairedSecretFailureMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code: unknown = Reflect.get(error, 'code');
    const message: unknown = Reflect.get(error, 'message');
    if (code === 'secret_settle_other_tab' && typeof message === 'string')
      return message;
  }
  return PAIRED_SECRET_UNREACHABLE_MESSAGE;
}

export function pairedSecretUpdateHint(
  appName: string,
  computerName: string | undefined,
): string {
  return `${appName} on ${computerName ?? 'your computer'} needs an update before it can receive secrets from this browser.`;
}

export const PAIRED_SECRET_UNREACHABLE_MESSAGE =
  "Couldn't reach your computer. Check that it's online.";

export const PAIRED_SECRET_OTHER_TAB_HINT =
  "Provide secrets from the tab that's connected to your computer.";

export const PAIRED_SECRET_UNREADABLE_HINT =
  'Provide these secrets on your computer.';
