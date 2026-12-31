import { BUILTIN_PLAN_DETECTION_RULES } from '@canopy/protocol/plan-detection';
import type { PlanDetectionRule } from './types';

export {
  BUILTIN_PLAN_DETECTION_RULES,
  BUILTIN_PLAN_DETECTION_RULE_IDS,
  normalizePlanDetectionRule,
  resolvePlanDetectionRules,
  type ResolvePlanDetectionRulesInput,
  type ResolvedPlanDetectionRules,
} from '@canopy/protocol/plan-detection';

/**
 * Look up a built-in by id. Returns `undefined` if no built-in matches —
 * useful when surfacing migrations or settings UI errors for unknown ids.
 */
export function getBuiltinPlanDetectionRule(
  id: string,
): PlanDetectionRule | undefined {
  return BUILTIN_PLAN_DETECTION_RULES.find((rule) => rule.id === id);
}
