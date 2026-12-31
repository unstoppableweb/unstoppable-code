import type { ConversationProjectedMessage } from '@canopy/app-core/conversation';
import type {
  ConversationPresentationRouting,
  ConversationTranscriptRow,
} from '../conversation-host-binding';
import type { ConversationV2State } from './types';
import { BACKGROUND_WORK_SETTINGS_KEPT } from '@/lib/cloud/background-work-wire';
import type { KeptSettingsWarning } from '@/lib/cloud/kept-settings-warnings-wire';

export function withKeptSettingsWarnings(
  state: ConversationV2State,
  warnings: readonly KeptSettingsWarning[] | undefined,
): ConversationV2State {
  const current = state.keptSettingsWarnings ?? [];
  const known = new Set(current.map((warning) => warning.sourceKey));
  const added = (warnings ?? []).filter((warning) => {
    if (known.has(warning.sourceKey)) return false;
    known.add(warning.sourceKey);
    return true;
  });
  return added.length === 0
    ? state
    : { ...state, keptSettingsWarnings: [...current, ...added] };
}

export function withKeptSettingsNotices(
  rows: ConversationTranscriptRow[],
  state: ConversationV2State,
  routing: ConversationPresentationRouting,
): ConversationTranscriptRow[] {
  const warnings = state.keptSettingsWarnings;
  if (warnings === undefined || warnings.length === 0) return rows;
  const bySourceKey = new Map(
    warnings.map((warning) => [warning.sourceKey, warning]),
  );
  const chatId = routing.identity.localChatId;
  const prefix = chatId.startsWith('cloud:') ? chatId : `cloud:${chatId}`;
  return rows.map((row) => {
    const message = row.canonical;
    const sourceKey = message.sourceKey;
    const warning =
      message.role === 'ASSISTANT' && typeof sourceKey === 'string'
        ? bySourceKey.get(sourceKey)
        : undefined;
    const first = row.projected[0];
    if (warning === undefined || sourceKey == null || first === undefined)
      return row;
    bySourceKey.delete(sourceKey);
    const notice: ConversationProjectedMessage = {
      scope: 'worktree',
      localChatId: chatId,
      localMessageId: `${prefix}:harness-warning:${BACKGROUND_WORK_SETTINGS_KEPT}:${sourceKey}`,
      canonicalMessageId: message.id,
      workspaceLocalId: routing.identity.workspaceLocalId,
      worktreeLocalId: routing.identity.worktreeLocalId,
      role: 'system',
      status: 'complete',
      content: warning.text,
      occurredAt: first.occurredAt,
      turnId: first.turnId,
      ...(first.presentationOrder === undefined
        ? {}
        : { presentationOrder: first.presentationOrder - 0.5 }),
    };
    return { ...row, projected: [notice, ...row.projected] };
  });
}
