import type {
  ApprovalCheck,
  ApprovalEvaluation,
  ApprovalEvaluationContext,
  ApprovalMode,
  ApprovalRule,
  ApprovalRuleSets,
} from '@canopy/protocol/approval-policy';
import type { ApprovalRuleScope } from '@canopy/protocol/approvals';

export interface ApprovalEvaluationInput {
  readonly canonical: {
    readonly check: ApprovalCheck;
    readonly workspaceRoot?: string;
    readonly pathCaseInsensitive?: boolean;
  };
  readonly mode: ApprovalMode;
  readonly rules: ApprovalRuleSets;
  readonly rulesUnreadable: boolean;
  readonly protectedFileWritePaths: readonly string[];
  readonly protectedFileWriteOnlyPaths: readonly string[];
}

export function approvalEvaluationContext({
  canonical,
  mode,
  rules,
  rulesUnreadable,
  protectedFileWritePaths,
  protectedFileWriteOnlyPaths,
}: ApprovalEvaluationInput): ApprovalEvaluationContext {
  const canonicalizationFailed =
    canonical.check.kind === 'file-write' &&
    canonical.check.resolvedPath === undefined;
  return {
    mode: rulesUnreadable ? 'ask' : mode,
    rules:
      canonicalizationFailed || rulesUnreadable
        ? {
            session: rules.session.filter((rule) => rule.behavior === 'deny'),
            project: rules.project.filter((rule) => rule.behavior === 'deny'),
            global: rules.global.filter((rule) => rule.behavior === 'deny'),
          }
        : rules,
    workspaceRoot: canonical.workspaceRoot,
    pathCaseInsensitive: canonical.pathCaseInsensitive,
    protectedFileWritePaths,
    protectedFileWriteOnlyPaths,
  };
}

type EvaluateApproval = (
  check: ApprovalCheck,
  context: ApprovalEvaluationContext,
) => ApprovalEvaluation;

function savedDenyOf(
  evaluate: EvaluateApproval,
  check: ApprovalCheck,
  context: ApprovalEvaluationContext,
): ApprovalEvaluation | undefined {
  const evaluation = evaluate(check, { ...context, mode: 'full-access' });
  return evaluation.outcome === 'deny' ? evaluation : undefined;
}

export function evaluateWithSentCommand(
  evaluate: EvaluateApproval,
  check: ApprovalCheck,
  context: ApprovalEvaluationContext,
): ApprovalEvaluation {
  const denied =
    check.kind === 'command' && check.sentCommand !== undefined
      ? savedDenyOf(evaluate, { ...check, command: check.sentCommand }, context)
      : undefined;
  return denied ?? evaluate(check, context);
}

export function scopeForMatchedRule(
  matchedRule: ApprovalRule | undefined,
  rules: ApprovalRuleSets,
): ApprovalRuleScope | 'once' {
  if (!matchedRule) {
    return 'once';
  }
  if (rules.session.includes(matchedRule)) {
    return 'session';
  }
  if (rules.project.includes(matchedRule)) {
    return 'project';
  }
  if (rules.global.includes(matchedRule)) {
    return 'global';
  }
  return 'once';
}
