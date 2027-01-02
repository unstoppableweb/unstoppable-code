import { classifyCodexTransportError } from '@canopy/execution-engine/node/codex-runtime/transport-errors';

export const TURN_END_STATE_KEY = 'canopy_turn_end_state';

export const TURN_END_STATES = [
  'provider_error_result',
  'child_exited',
  'child_launch_failed',
  'transport_closed',
  'deadline',
  'shared_restart',
  'managed_session_failed',
] as const;

export type TurnEndState = (typeof TURN_END_STATES)[number];

const TURN_END_STATE_SET: ReadonlySet<unknown> = new Set(TURN_END_STATES);

export function isTurnEndState(value: unknown): value is TurnEndState {
  return TURN_END_STATE_SET.has(value);
}

export function turnEndStateStamp(state: TurnEndState | null): {
  [TURN_END_STATE_KEY]?: TurnEndState;
} {
  return state === null ? {} : { [TURN_END_STATE_KEY]: state };
}

const TRANSPORT_ERRNO_CODES: ReadonlySet<unknown> = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETDOWN',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_SOCKET',
]);
const DEADLINE_ERRNO_CODES: ReadonlySet<unknown> = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);

function readProperty(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  const property: unknown = Reflect.get(value, key);
  return property;
}

const MAX_CAUSE_DEPTH = 4;

function errnoState(error: unknown): TurnEndState | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (current === null || typeof current !== 'object' || seen.has(current)) {
      return null;
    }
    seen.add(current);
    const syscall = readProperty(current, 'syscall');
    if (typeof syscall === 'string' && syscall.startsWith('spawn')) {
      return 'child_launch_failed';
    }
    const code = readProperty(current, 'code');
    if (DEADLINE_ERRNO_CODES.has(code)) return 'deadline';
    if (TRANSPORT_ERRNO_CODES.has(code)) return 'transport_closed';
    current = readProperty(current, 'cause');
  }
  return null;
}

export function claudeQueryFailureState(error: unknown): TurnEndState | null {
  switch (readProperty(error, 'errorClass')) {
    case 'process_exited_nonzero':
    case 'process_killed_by_signal':
      return 'child_exited';
    case 'executable_not_found':
    case 'executable_launch_failed':
    case 'spawn_failed':
      return 'child_launch_failed';
    case 'initialize_timeout':
      return 'deadline';
    case 'error_result':
      return 'provider_error_result';
    default:
      return errnoState(error);
  }
}

export function codexTurnFailureState(
  error: unknown,
  appServerExitedDuringTurn: boolean,
): TurnEndState | null {
  switch (classifyCodexTransportError(error)?.codex_error_code) {
    case 'app_server_request_timeout':
      return 'deadline';
    case 'app_server_shared_restart':
      return 'shared_restart';
    case 'thread_closing':
      return 'transport_closed';
    default:
      return appServerExitedDuringTurn ? 'child_exited' : errnoState(error);
  }
}
