import type {
  BotActiveHours,
  BotWorkItem,
  BotWorkPersonStatus,
} from '@canopy/protocol/canopy-core';

/** `window.api.botWork`: this computer's own app windows only. */
export interface BotWorkApi {
  list(request: { readonly botId: string }): Promise<BotWorkListResponse>;
  apply(request: {
    readonly botId: string;
    readonly change: BotWorkPersonChange;
  }): Promise<BotWorkApplyResponse>;
  /**
   * Shows the Bot's Work panel in the main window, on one item when given:
   * Open on a chat's tracking line and the check-in card, from whichever
   * window shows the chat. The header's own open only records the event.
   */
  openPanel(request: BotWorkPanelOpenRequest): Promise<void>;
  /** The main window: a request main checked, to show the panel. */
  onPanelOpen(callback: (request: BotWorkPanelOpenRequest) => void): () => void;
}

/** Where the person opened the Work panel from. */
export type BotWorkPanelEntryPoint = 'header' | 'chat_line' | 'check_in_card';

export interface BotWorkPanelOpenRequest {
  readonly botId: string;
  readonly itemId: string | null;
  readonly entryPoint: BotWorkPanelEntryPoint;
}

/** A Bot's Work panel read over `bots:work:list`. */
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

/** The person's change from the Work panel, over `bots:work:apply`. */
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
  /** The write may have landed; the panel reads the record again. */
  | { readonly kind: 'outcome_unknown' };
