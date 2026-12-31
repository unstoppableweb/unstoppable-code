import {
  APPROVAL_CANCELLED_MESSAGE,
  APPROVAL_CHECK_FAILED_MESSAGE,
  FAIL_CLOSED_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
  SAFETY_DENIED_MESSAGE_PREFIX,
  USER_DENIED_MESSAGE,
  safetyDeniedMessage,
  savedRuleDeniedMessage,
  type SavedRuleDenialScope,
} from '@canopy/protocol/approvals';

export type ToolDenialAttribution =
  | 'safety-rule'
  | 'saved-rule'
  | 'user'
  | 'policy'
  | 'unanswered';

export interface ToolDenial {
  attribution: ToolDenialAttribution;
  message: string;
  safetyLabel?: string;
  savedRuleScope?: SavedRuleDenialScope;
  userReason?: string;
}

export const HOOK_FAILURE_FALLBACK_MESSAGE =
  'A hook stopped this tool call without a message.';

const TOOL_DENIAL_HEADINGS: Record<ToolDenialAttribution, string> = {
  'safety-rule': 'Blocked by safety rule',
  'saved-rule': 'Blocked by saved rule',
  user: 'Denied by you',
  policy: 'Blocked by approval system',
  unanswered: 'Not answered in time',
};

const HOOK_ERROR_PREFIX = /^\s*PreToolUse:[\w.-]+ hook error:[ \t]*/;

const USER_DENIED_REASON_PREFIX = `${USER_DENIED_MESSAGE.slice(0, -1)}: `;

const CLAUDE_USER_REJECTED_MESSAGE = 'User rejected tool use';

const CLAUDE_ERROR_PREFIX = 'Error: ';

const UNANSWERED_MESSAGE_OPENINGS = [
  'The user has not answered this approval yet.',
  'The user has not answered this question yet.',
];

const SAVED_RULE_SCOPES: readonly SavedRuleDenialScope[] = [
  'session',
  'project',
  'global',
  'repository',
];

const POLICY_MESSAGES: ReadonlySet<string> = new Set([
  POLICY_DENIED_FALLBACK_MESSAGE,
  FAIL_CLOSED_MESSAGE,
  APPROVAL_CANCELLED_MESSAGE,
  APPROVAL_CHECK_FAILED_MESSAGE,
]);

export function stripHookErrorPrefix(output: string): string {
  const match = HOOK_ERROR_PREFIX.exec(output);
  if (match == null) return output;
  const rest = output.slice(match[0].length);
  return rest.trim() === '' ? HOOK_FAILURE_FALLBACK_MESSAGE : rest;
}

export function classifyToolDenial(output: string): ToolDenial | null {
  const displayMessage = stripHookErrorPrefix(output).trimStart();
  const message = displayMessage.trimEnd();
  const userMessage = displayMessage.startsWith(CLAUDE_ERROR_PREFIX)
    ? displayMessage.slice(CLAUDE_ERROR_PREFIX.length)
    : displayMessage;
  if (
    userMessage.trimEnd() === USER_DENIED_MESSAGE ||
    message === CLAUDE_USER_REJECTED_MESSAGE
  ) {
    return { attribution: 'user', message: userMessage.trimEnd() };
  }
  if (userMessage.startsWith(USER_DENIED_REASON_PREFIX)) {
    const userReason = userMessage.slice(USER_DENIED_REASON_PREFIX.length);
    if (userReason.trim() === '') return null;
    return { attribution: 'user', message: userMessage, userReason };
  }
  if (
    UNANSWERED_MESSAGE_OPENINGS.some((opening) =>
      userMessage.startsWith(opening),
    )
  ) {
    return { attribution: 'unanswered', message: userMessage.trimEnd() };
  }
  if (POLICY_MESSAGES.has(message)) {
    return { attribution: 'policy', message };
  }
  if (message.startsWith(SAFETY_DENIED_MESSAGE_PREFIX)) {
    const labelEnd = message.indexOf(')', SAFETY_DENIED_MESSAGE_PREFIX.length);
    if (labelEnd < 0) return null;
    const safetyLabel = message.slice(
      SAFETY_DENIED_MESSAGE_PREFIX.length,
      labelEnd,
    );
    if (safetyLabel === '' || message !== safetyDeniedMessage(safetyLabel)) {
      return null;
    }
    return { attribution: 'safety-rule', message, safetyLabel };
  }
  const savedRuleScope = SAVED_RULE_SCOPES.find(
    (scope) => message === savedRuleDeniedMessage(scope),
  );
  if (savedRuleScope != null) {
    return { attribution: 'saved-rule', message, savedRuleScope };
  }
  return null;
}

export function isToolDenial(output: string): boolean {
  return classifyToolDenial(output) !== null;
}

export function toolDenialHeading(denial: ToolDenial): string {
  return TOOL_DENIAL_HEADINGS[denial.attribution];
}

export function toolDenialDetail(denial: ToolDenial): string {
  const source = toolDenialHeading(denial);
  if (denial.safetyLabel != null) return `${source} · ${denial.safetyLabel}`;
  if (denial.savedRuleScope != null) {
    return `${source} · ${denial.savedRuleScope} scope`;
  }
  return source;
}
