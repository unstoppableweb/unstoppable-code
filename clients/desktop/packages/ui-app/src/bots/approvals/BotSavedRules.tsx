'use client';

import type { JSX } from 'react';
import {
  SettingsListItemRow,
  SettingsRowsRow,
  SettingsRowsValue,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';

export interface BotSavedUploadRule {
  readonly kind: 'upload';
  readonly ruleId: string;
  readonly botId: string;
  readonly origin: string;
  readonly path: string | null;
}

export interface BotSavedModeException {
  readonly kind: 'mode-exception';
  readonly botId: string;
  readonly actionKey: string;
}

export type BotSavedRule = BotSavedUploadRule | BotSavedModeException;

export const BOT_SAVED_RULES_COPY = {
  botSettingsTitle: 'Always allowed',
  botSettingsDescription: (botName: string): string =>
    `Approvals you saved for ${botName}. Other Bots still ask.`,
  botSettingsEmpty: 'Nothing saved yet.',
  permissionsTitle: 'Bot rules',
  permissionsDescription:
    'Let one Bot upload to a site without asking, in its own chats.',
  uploadKind: 'Browser upload',
  modeKind: 'Bot mode exception',
  savedFrom: 'Saved from an approval',
  allow: 'Allow',
  modeOnly: 'Bot mode only',
  sitesStillAsk: 'Each site still asks',
  uploadFiles: 'Upload files in the browser',
  dropFiles: 'Drop files in the browser',
  unavailable: "Saved approvals aren't available right now.",
  removeFailed: "Couldn't remove it. Try again.",
} as const;

export function botSavedRuleId(rule: BotSavedRule): string {
  return rule.kind === 'upload'
    ? rule.ruleId
    : `${rule.botId}:${rule.actionKey}`;
}

const UPLOAD_ACTION_LABELS: Readonly<Record<string, string>> = {
  'browser.upload_files': BOT_SAVED_RULES_COPY.uploadFiles,
  'browser.drop_files': BOT_SAVED_RULES_COPY.dropFiles,
};

function isUploadModeException(rule: BotSavedRule): boolean {
  return (
    rule.kind === 'mode-exception' &&
    UPLOAD_ACTION_LABELS[rule.actionKey] !== undefined
  );
}

export function botModeExceptionLabel(actionKey: string): string {
  const known = UPLOAD_ACTION_LABELS[actionKey];
  if (known !== undefined) return known;
  const words = actionKey
    .replace(/^(tool|native):/, '')
    .replace(/\.untrusted$/, '')
    .split(/[._:\-\s]+/)
    .filter((word) => word !== '')
    .join(' ');
  return words === ''
    ? actionKey
    : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

export function botSavedRuleLabel(rule: BotSavedRule): string {
  if (rule.kind === 'mode-exception')
    return botModeExceptionLabel(rule.actionKey);
  return rule.path === null ? rule.origin : `${rule.origin} → ${rule.path}`;
}

export function botSavedRuleDescription(
  rule: BotSavedRule,
  botName: string | null,
): string {
  const kind =
    rule.kind === 'upload'
      ? BOT_SAVED_RULES_COPY.uploadKind
      : BOT_SAVED_RULES_COPY.modeKind;
  const parts = [
    kind,
    ...(botName === null ? [] : [`Bot: ${botName}`]),
    isUploadModeException(rule)
      ? BOT_SAVED_RULES_COPY.sitesStillAsk
      : BOT_SAVED_RULES_COPY.savedFrom,
  ];
  return parts.join(' · ');
}

export interface BotSavedRuleRowsProps {
  readonly rules: readonly BotSavedRule[];
  readonly botName?: (botId: string) => string;
  readonly removing: ReadonlySet<string>;
  readonly onRemove: (rule: BotSavedRule) => void;
}

export function BotSavedRuleRows({
  rules,
  botName,
  removing,
  onRemove,
}: BotSavedRuleRowsProps): JSX.Element {
  return (
    <>
      {rules.map((rule) => {
        const id = botSavedRuleId(rule);
        return (
          <SettingsListItemRow
            key={id}
            dataTestId={`bot-saved-rule-${id}`}
            label={
              rule.kind === 'upload' ? (
                <code
                  className={`${REPLAY_BLOCK_CLASS} block truncate font-mono`}
                >
                  {botSavedRuleLabel(rule)}
                </code>
              ) : (
                <span className="block truncate">
                  {botSavedRuleLabel(rule)}
                </span>
              )
            }
            description={botSavedRuleDescription(
              rule,
              botName === undefined ? null : botName(rule.botId),
            )}
            control={
              <SettingsRowsValue>
                {isUploadModeException(rule)
                  ? BOT_SAVED_RULES_COPY.modeOnly
                  : BOT_SAVED_RULES_COPY.allow}
              </SettingsRowsValue>
            }
            onRemove={(): void => onRemove(rule)}
            removeLabel={`Remove ${botSavedRuleLabel(rule)}`}
            removeDisabled={removing.has(id)}
            removeTestId={`bot-saved-rule-remove-${id}`}
          />
        );
      })}
    </>
  );
}

export interface BotSavedRulesSectionProps {
  readonly botName: string;
  readonly rules: readonly BotSavedRule[] | null;
  readonly removing: ReadonlySet<string>;
  readonly problem: string | null;
  readonly onRemove: (rule: BotSavedRule) => void;
}

export function BotSavedRulesSection({
  botName,
  rules,
  removing,
  problem,
  onRemove,
}: BotSavedRulesSectionProps): JSX.Element {
  return (
    <SettingsRowsRow
      label={BOT_SAVED_RULES_COPY.botSettingsTitle}
      dataTestId="bot-settings-saved-rules"
      control={
        rules === null || rules.length === 0 ? (
          <SettingsRowsValue>
            {rules === null
              ? BOT_SAVED_RULES_COPY.unavailable
              : BOT_SAVED_RULES_COPY.botSettingsEmpty}
          </SettingsRowsValue>
        ) : undefined
      }
    >
      {rules === null || rules.length === 0 ? null : (
        <>
          <span className={`text-xs fg-secondary ${REPLAY_MASK_CLASS}`}>
            {BOT_SAVED_RULES_COPY.botSettingsDescription(botName)}
          </span>
          <BotSavedRuleRows
            rules={rules}
            removing={removing}
            onRemove={onRemove}
          />
        </>
      )}
      {problem !== null ? (
        <span
          role="status"
          className="text-xs fg-secondary"
          data-testid="bot-settings-saved-rules-problem"
        >
          {problem}
        </span>
      ) : null}
    </SettingsRowsRow>
  );
}
