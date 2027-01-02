import type {
  BotActiveHours,
  BotWorkItem,
  BotWorkPersonStatus,
} from '@canopy/protocol/canopy-core';

export interface BotWorkApi {
  list(request: { readonly botId: string }): Promise<BotWorkListResponse>;
  apply(request: {
    readonly botId: string;
    readonly change: BotWorkPersonChange;
  }): Promise<BotWorkApplyResponse>;
  openPanel(
    request: BotWorkPanelOpenRequest & { readonly inPlace: boolean },
  ): Promise<void>;
  onPanelOpen(callback: (request: BotWorkPanelOpenRequest) => void): () => void;
}

export const BOT_WORK_PANEL_ENTRY_POINTS = [
  'primary_tab',
  'bot_menu',
  'activity',
  'chat_line',
  'check_in_card',
  'agent_action',
  'decision',
] as const;

export type BotWorkPanelEntryPoint =
  (typeof BOT_WORK_PANEL_ENTRY_POINTS)[number];

export interface BotWorkPanelOpenRequest {
  readonly botId: string;
  readonly itemId: string | null;
  readonly entryPoint: BotWorkPanelEntryPoint;
}

export type BotWorkListResponse =
  | {
      readonly kind: 'ok';
      readonly items: readonly BotWorkItem[];
      readonly checkIns: {
        readonly enabled: boolean;
        readonly offerDismissed: boolean;
        readonly activeHours: BotActiveHours | null;
        readonly nextDueAt: string | null;
      };
    }
  | { readonly kind: 'unavailable' };

export type BotWorkPersonChange =
  | {
      readonly kind: 'set_status';
      readonly itemId: string;
      readonly status: BotWorkPersonStatus;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'delete';
      readonly itemId: string;
      readonly expectedRevision: number;
    };

export type BotWorkApplyResponse =
  | { readonly kind: 'ok'; readonly item: BotWorkItem }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'revision_conflict'
        | 'item_not_found'
        | 'not_allowed'
        | 'invalid_change';
    }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'outcome_unknown' };
