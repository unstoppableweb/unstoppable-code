import {
  chatInputDeliveryFailure,
  chatInputRefusal,
  type ChatInputDeliveryFailure,
  type ChatInputRefusal,
  type ChatInputRefusalCode,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { isCodexRecoverableProcessExitError } from './connection';

export type CodexSteerErrorClassification =
  | { kind: 'refusal'; refusal: ChatInputRefusal }
  | { kind: 'failure'; failure: ChatInputDeliveryFailure };

const EXACT_REFUSALS: ReadonlyMap<string, ChatInputRefusalCode> = new Map([
  ['no active turn to steer', 'no-active-turn'],
  ['cannot steer a compact turn', 'compact-turn'],
  ['cannot steer a review turn', 'review-turn'],
  ['active turn uses a different output schema', 'output-schema-mismatch'],
  ['expectedTurnId must not be empty', 'empty-expected-turn-id'],
  ['input must not be empty', 'empty-input'],
  ['Server is draining; retry after reconnecting', 'not-steerable'],
  ['Server overloaded; retry later.', 'not-steerable'],
  ['Not initialized', 'not-steerable'],
  [
    'remote image URLs are not supported; use an inline data URL instead',
    'not-steerable',
  ],
  [
    'direct app-server input is not allowed for multi-agent v2 sub-agents',
    'not-steerable',
  ],
]);

const PATTERN_REFUSALS: ReadonlyArray<readonly [RegExp, ChatInputRefusalCode]> =
  [
    [
      /^expected active turn id `[\s\S]*` but found `[\s\S]*`$/,
      'turn-id-mismatch',
    ],
    [/^Invalid request: /, 'not-steerable'],
    [/^.+ requires experimentalApi capability$/, 'not-steerable'],
    [/^invalid thread id: /, 'not-steerable'],
    [/^thread not found: /, 'not-steerable'],
    [/^failed to load configuration: /, 'not-steerable'],
    [/^Input exceeds the maximum length of \d+ characters\.$/, 'not-steerable'],
  ];

function refusalCode(message: string): ChatInputRefusalCode | undefined {
  const exact = EXACT_REFUSALS.get(message);
  if (exact) return exact;
  for (const [pattern, code] of PATTERN_REFUSALS)
    if (pattern.test(message)) return code;
  return undefined;
}

function isRequestTimeout(error: Error): boolean {
  return error.name === 'CodexAppServerRequestTimeoutError';
}

export function classifyCodexSteerError(
  error: unknown,
): CodexSteerErrorClassification {
  if (isCodexRecoverableProcessExitError(error))
    return {
      kind: 'failure',
      failure: chatInputDeliveryFailure('process-exit'),
    };
  if (!(error instanceof Error))
    return {
      kind: 'failure',
      failure: chatInputDeliveryFailure('transport-error'),
    };
  if (isRequestTimeout(error))
    return {
      kind: 'failure',
      failure: chatInputDeliveryFailure('steer-timeout'),
    };
  const code = refusalCode(error.message);
  return code
    ? { kind: 'refusal', refusal: chatInputRefusal(code) }
    : {
        kind: 'failure',
        failure: chatInputDeliveryFailure('transport-error'),
      };
}
