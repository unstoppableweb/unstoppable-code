import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import { resolveClaudeForkResume } from '@canopy/agent-transcript/lib/claude-fork-resume';
import {
  CORE_CHAT_HOSTED_TURN_BASE_FIELDS,
  CORE_CHAT_HOSTED_TURN_MAX_SESSION_RULES,
  CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
  CoreApprovalStoredRuleSchema,
  CoreChatHostedTurnSettingsSchema,
  type CoreApprovalStoredRule,
  type CoreChatHostedTurnSettingField,
  type CoreChatHostedTurnSettingsGetResult,
} from '@canopy/protocol/canopy-core';
import {
  fromPortableApprovalRule,
  toPortableApprovalRule,
} from '../agent/approvals';
import { switchingBackSettlesHistory } from './state/lib/chat-set-model-reducer';

type HostedTurnChat = NonNullable<CoreChatHostedTurnSettingsGetResult['chat']>;

export function owesPointInTimeFork(
  tab: Pick<
    PersistedChatTab,
    'claudeForkSessionOnNextSend' | 'forkedFrom' | 'sdkSessionId'
  >,
): boolean {
  return (
    tab.claudeForkSessionOnNextSend === true &&
    tab.forkedFrom?.resumePointRequired === true &&
    tab.sdkSessionId !== undefined
  );
}

function portableRule(
  rule: NonNullable<PersistedChatTab['sessionApprovalRules']>[number],
): CoreApprovalStoredRule | undefined {
  try {
    const parsed = CoreApprovalStoredRuleSchema.safeParse(
      toPortableApprovalRule(rule),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function portableSessionRules(
  rules: NonNullable<PersistedChatTab['sessionApprovalRules']>,
): CoreApprovalStoredRule[] | undefined {
  const deny: CoreApprovalStoredRule[] = [];
  const allow: CoreApprovalStoredRule[] = [];
  for (const rule of rules) {
    const portable = portableRule(rule);
    if (portable) (portable.behavior === 'allow' ? allow : deny).push(portable);
    else if (rule.behavior !== 'allow') return undefined;
  }
  return deny.length > CORE_CHAT_HOSTED_TURN_MAX_SESSION_RULES
    ? undefined
    : [...deny, ...allow].slice(0, CORE_CHAT_HOSTED_TURN_MAX_SESSION_RULES);
}

export function readableSessionRules(
  rules: NonNullable<PersistedChatTab['sessionApprovalRules']>,
): NonNullable<PersistedChatTab['sessionApprovalRules']> | undefined {
  const readable = portableSessionRules(rules);
  if (!readable) return undefined;
  const kept = new Set(readable.map((rule) => JSON.stringify(rule)));
  return rules.flatMap((rule) => {
    const portable = portableRule(rule);
    return portable && kept.has(JSON.stringify(portable))
      ? [fromPortableApprovalRule(portable)]
      : [];
  });
}

function asForkStartingFresh(tab: PersistedChatTab): PersistedChatTab {
  const fresh: PersistedChatTab = { ...tab };
  delete fresh.sdkSessionId;
  delete fresh.claudeForkSessionOnNextSend;
  if (tab.forkedFrom) {
    fresh.forkedFrom = { ...tab.forkedFrom, modelContext: 'fresh' };
    delete fresh.forkedFrom.resumePointRequired;
  }
  return fresh;
}

export function projectHostedTurnSettings(
  tab: PersistedChatTab,
  options: {
    readonly owedHistoryUnreadable?: boolean;
    readonly includeBillingChoice?: boolean;
    readonly includeForkToolResults?: boolean;
  } = {},
): HostedTurnChat {
  const settings: Partial<Record<CoreChatHostedTurnSettingField, unknown>> = {};
  const unreadable: CoreChatHostedTurnSettingField[] = [];
  const fields = options.includeBillingChoice
    ? CORE_CHAT_HOSTED_TURN_SETTING_FIELDS
    : CORE_CHAT_HOSTED_TURN_BASE_FIELDS;
  const resume = owesPointInTimeFork(tab)
    ? resolveClaudeForkResume(tab.messages, tab.forkedFrom?.atMessageId)
    : undefined;
  const served =
    !resume?.toolResults || options.includeForkToolResults === true;
  const shown = served ? tab : asForkStartingFresh(tab);
  for (const field of fields) {
    const stored = shown[field];
    if (stored === undefined) continue;
    if (stored === null && field !== 'billingExplicitlyChosen') continue;
    if (
      field === 'providerSwitchSeedPending' &&
      options.owedHistoryUnreadable === true
    ) {
      unreadable.push(field);
      continue;
    }
    const value =
      field === 'sessionApprovalRules'
        ? portableSessionRules(tab.sessionApprovalRules ?? [])
        : field === 'aiCreditsRouting'
          ? { activatedAt: 0, ...tab.aiCreditsRouting }
          : stored;
    const parsed =
      CoreChatHostedTurnSettingsSchema.shape[field].safeParse(value);
    if (value === undefined || !parsed.success) unreadable.push(field);
    else settings[field] = parsed.data;
  }
  return {
    settings: CoreChatHostedTurnSettingsSchema.parse(settings),
    answered: fields.filter((field) => !unreadable.includes(field)),
    unreadable,
    model: tab.model ?? null,
    ...(resume && served
      ? {
          claudeForkResumeAt: resume.resumeAt,
          ...(resume.toolResults && {
            claudeForkToolResults: resume.toolResults,
          }),
        }
      : {}),
    ...(tab.providerSwitchSeedPending === true &&
    switchingBackSettlesHistory(tab)
      ? { switchBackSettlesHistory: true }
      : {}),
  };
}
