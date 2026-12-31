export type DaemonClaudeCustodyRefusal = 'route_unsupported' | 'native_auth';

export type DaemonClaudeLoginProblem =
  | 'signed_out'
  | 'unsupported'
  | 'unchecked';

export class CustodyRefusedError extends Error {
  constructor(
    readonly reason: DaemonClaudeCustodyRefusal,
    readonly problem: DaemonClaudeLoginProblem,
    message: string,
    readonly preferencesUnread = false,
    readonly usageLimit?: 'reached' | 'unread',
  ) {
    super(message);
  }
}

export const USAGE_LIMIT_REACHED_ADVICE =
  "You've reached your Claude usage limit. Send your message again after it resets.";

export const USAGE_LIMIT_UNREAD_ADVICE =
  "Couldn't read this computer's saved Claude usage limit. Open the desktop app on this computer to reset it, then send your message again.";

export function claudeLoginAdvice(error: unknown): string | undefined {
  if (!(error instanceof CustodyRefusedError) || error.reason !== 'native_auth')
    return undefined;
  if (error.usageLimit === 'reached') return USAGE_LIMIT_REACHED_ADVICE;
  if (error.usageLimit === 'unread') return USAGE_LIMIT_UNREAD_ADVICE;
  switch (error.problem) {
    case 'signed_out':
      return "Claude isn't signed in on this computer. Sign in to Claude, then send your message again.";
    case 'unsupported':
      return "The background service can't use the Claude login on this computer. Sign in with a Claude subscription as the user that runs the service, then send your message again.";
    case 'unchecked':
      return "Couldn't confirm the Claude login on this computer. Send your message again.";
  }
}
