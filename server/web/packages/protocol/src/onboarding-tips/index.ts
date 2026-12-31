export const ONBOARDING_TIP_IDS = [
  'workflows',
  'worktree-chat',
  'workflows-schedule',
  'org-project-connectors',
  'steer-by-default',
  'share-artifact',
  'recommended-connectors-hint',
] as const;

export type OnboardingTipId = (typeof ONBOARDING_TIP_IDS)[number];

export const CLAUDE_CONNECTOR_NOTICE_DISMISSAL_ID = 'claude-connector-notice';
export const ONBOARDING_DISMISSAL_IDS = [
  ...ONBOARDING_TIP_IDS,
  CLAUDE_CONNECTOR_NOTICE_DISMISSAL_ID,
] as const;

export type OnboardingDismissalId = (typeof ONBOARDING_DISMISSAL_IDS)[number];

const TIP_ID_SET: ReadonlySet<string> = new Set(ONBOARDING_TIP_IDS);

export function isOnboardingTipId(value: unknown): value is OnboardingTipId {
  return typeof value === 'string' && TIP_ID_SET.has(value);
}

export type OnboardingTipDismissals = Readonly<
  Partial<Record<OnboardingDismissalId, string>>
>;

export interface OnboardingTipsState {
  readonly dismissed: OnboardingTipDismissals;
}

export type OnboardingTipsUpdate =
  | { readonly action: 'dismiss'; readonly tipId: OnboardingDismissalId }
  | { readonly action: 'reset' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeOnboardingTipDismissals(
  value: unknown,
): OnboardingTipDismissals {
  if (!isRecord(value)) return {};
  const dismissed: Partial<Record<OnboardingDismissalId, string>> = {};
  for (const id of ONBOARDING_DISMISSAL_IDS) {
    const at = value[id];
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) {
      dismissed[id] = at;
    }
  }
  return dismissed;
}

export function parseOnboardingTipsState(
  value: unknown,
): OnboardingTipsState | null {
  if (!isRecord(value) || !isRecord(value.dismissed)) return null;
  return { dismissed: normalizeOnboardingTipDismissals(value.dismissed) };
}

export function parseOnboardingTipsUpdate(
  value: unknown,
): OnboardingTipsUpdate | null {
  if (!isRecord(value)) return null;
  if (value.action === 'reset') return { action: 'reset' };
  if (
    value.action === 'dismiss' &&
    (isOnboardingTipId(value.tipId) ||
      value.tipId === CLAUDE_CONNECTOR_NOTICE_DISMISSAL_ID)
  ) {
    return { action: 'dismiss', tipId: value.tipId };
  }
  return null;
}

export function retainPermanentOnboardingDismissals(
  current: OnboardingTipDismissals,
): OnboardingTipDismissals {
  const dismissedAt = current[CLAUDE_CONNECTOR_NOTICE_DISMISSAL_ID];
  return dismissedAt === undefined
    ? {}
    : { [CLAUDE_CONNECTOR_NOTICE_DISMISSAL_ID]: dismissedAt };
}

export function applyOnboardingTipsUpdate(
  current: OnboardingTipDismissals,
  update: OnboardingTipsUpdate,
  now: Date,
): OnboardingTipDismissals {
  if (update.action === 'reset')
    return retainPermanentOnboardingDismissals(current);
  if (current[update.tipId] !== undefined) return current;
  return { ...current, [update.tipId]: now.toISOString() };
}

export interface OnboardingTipsQueryMap {
  'onboardingTips.get': {
    args: Record<string, never>;
    result: OnboardingTipsState;
  };
}

export interface OnboardingTipsCommandMap {
  'onboardingTips.update': {
    args: OnboardingTipsUpdate;
    result: OnboardingTipsState;
  };
}
