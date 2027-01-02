import {
  CopilotSdkErrorTypeSchema,
  type CopilotRecipientRefusal,
  type CopilotSdkErrorType,
} from '@canopy/protocol/copilot-recipient';

export type CopilotFailureReason = Extract<
  CopilotRecipientRefusal,
  | 'provider_error'
  | 'limit'
  | 'invalid'
  | 'auth'
  | 'start_timeout'
  | 'exited_during_startup'
  | 'version_mismatch'
  | 'not_installed'
  | 'refresh_failed'
>;

export class CopilotRecipientFailure extends Error {
  constructor(
    message: string,
    readonly reason: CopilotFailureReason,
    readonly errorType?: CopilotSdkErrorType,
    readonly field?: string,
  ) {
    super(message);
  }
}

interface WireIssue {
  readonly code?: string;
  readonly path: readonly PropertyKey[];
}

export function parseCopilotWire<T>(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: readonly WireIssue[] } };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const path = issue?.path ?? [];
  const open = path.indexOf('arguments');
  throw new CopilotRecipientFailure(
    'Copilot recipient unavailable.',
    issue?.code === 'too_big' ? 'limit' : 'invalid',
    undefined,
    (open < 0 ? path : path.slice(0, open + 1)).map(String).join('.') ||
      'message',
  );
}

export function copilotSdkErrorType(value: unknown): CopilotSdkErrorType {
  const parsed = CopilotSdkErrorTypeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'other';
}

const POLICY_REFUSAL = [
  /not authorized to use this copilot feature/i,
  /access denied by (?:copilot )?policy/i,
];

export function isCopilotPolicyRefusal(error: unknown): boolean {
  return POLICY_REFUSAL.some((pattern) => pattern.test(messageOf(error)));
}

export function isCopilotNoSeatRefusal(error: unknown): boolean {
  return /\b403\b/.test(messageOf(error));
}

export function isCopilotNetworkFailure(error: unknown): boolean {
  return /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|network/i.test(
    messageOf(error),
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : '';
}
