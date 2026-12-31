import type { BotId } from '../chat-targets';
import type { BotContentFinding, SharedBotScreeningResult } from './screening';
import type { SharedBotDocument } from './share';
import type { SharedBotSummary } from './share-api';
import type { BotShareFixRequest, BotShareFixResponse } from './share-fix';

export type BotShareAudience = 'team' | 'organization' | 'public';

export interface BotShareInclude {
  readonly plugins: boolean;
  readonly routines: boolean;
}

export interface BotShareExclusionView {
  readonly kind: 'plugin' | 'routine';
  readonly id?: string;
  readonly label: string;
  readonly reason:
    | 'local-only'
    | 'not-in-catalog'
    | 'not-set-up'
    | 'project-target'
    | 'if-command'
    | 'one-time'
    | 'workflow'
    | 'agent-limits'
    | 'needs-plugin'
    | 'plan-only'
    | 'approval-mode'
    | 'too-many'
    | 'not-installable';
  readonly detail?: string;
}

export interface BotShareView {
  readonly sharedBotId: string;
  readonly audience: BotShareAudience;
  readonly publishedAt: string;
  readonly includePlugins: boolean;
  readonly includeRoutines: boolean;
  readonly link: string | null;
}

export interface BotShareStateRequest {
  readonly botId: string;
  readonly include?: BotShareInclude;
}

export interface BotShareRecordRequest {
  readonly botId: string;
  readonly recordOnly: true;
}

export interface BotShareRecordState {
  readonly sharedBotId: string | null;
}

export interface BotShareState {
  readonly share: BotShareView | null;
  readonly remote:
    | { readonly status: 'none' }
    | { readonly status: 'ok'; readonly summary: SharedBotSummary }
    | { readonly status: 'unconfirmed' }
    | { readonly status: 'unavailable' }
    | { readonly status: 'other_account'; readonly message: string };
  readonly include: BotShareInclude;
  readonly currentContentHash: string;
  readonly changedSinceShared: boolean;
  readonly document: SharedBotDocument;
  readonly published?: SharedBotDocument;
  readonly excluded: readonly BotShareExclusionView[];
  readonly screening: SharedBotScreeningResult;
  readonly notice?: BotShareNotice;
  readonly earlierShareFailure?: {
    readonly reason: BotShareFailureReason;
    readonly message: string;
  };
}

export type BotShareNotice = 'earlier_share_cancelled';

export interface BotSharePublishRequest {
  readonly botId: string;
  readonly audience: BotShareAudience;
  readonly teamId?: string;
  readonly organizationId?: string;
  readonly include: BotShareInclude;
  readonly expectedContentHash?: string;
  readonly expectedUpdatedAt?: string;
  readonly expectedPublicShareId?: string | null;
  readonly expectedSharedBotId?: string;
  readonly expectedAccountId: string;
  readonly previewContentHash: string;
  readonly update?: true;
}

export interface BotShareRetryLinkRequest {
  readonly botId: string;
  readonly retryPublicLink: true;
  readonly expectedSharedBotId: string;
  readonly expectedAccountId: string;
  readonly expectedContentHash: string;
  readonly expectedUpdatedAt: string;
  readonly expectedPublicShareId: string | null;
}

export interface BotShareStopRequest {
  readonly botId: string;
  readonly expectedSharedBotId: string | null;
  readonly forget?: true;
  readonly forDelete?: true;
}

export const BOT_SHARE_FAILURE_REASONS = [
  'experiment_off',
  'not_allowed',
  'secret_detected',
  'content_changed',
  'unconfirmed',
  'changed_elsewhere',
  'share_state_unreadable',
  'other_account',
  'failed',
] as const;

export type BotShareFailureReason = (typeof BOT_SHARE_FAILURE_REASONS)[number];

export type BotSharePublishResponse =
  | {
      readonly ok: true;
      readonly share: BotShareView;
      readonly publicLinkFailed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: BotShareFailureReason;
      readonly message: string;
      readonly findings?: readonly BotContentFinding[];
      readonly savedShare?: BotShareView;
    };

export type BotShareStopResponse =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: BotShareFailureReason;
      readonly message: string;
    };

export type SharedBotSource =
  | {
      readonly kind: 'public';
      readonly externalId: string;
      readonly linkId?: string;
    }
  | { readonly kind: 'shared'; readonly sharedBotId: string };

export interface BotShareImportInspection {
  readonly document: SharedBotDocument;
  readonly authorUsername: string | null;
  readonly contentHash: string;
  readonly missingRefs: readonly string[] | null;
  readonly uninstallableRefs: readonly string[];
  readonly existingBotIds: readonly BotId[];
  readonly archivedBotIds: readonly BotId[];
  readonly pendingImport: boolean;
  readonly botsEnabled: boolean;
  readonly reviewerDigest: string | null;
  readonly signedIn: boolean;
}

export type BotShareImportFailureReason =
  | 'experiment_off'
  | 'login_required'
  | 'account_changed'
  | 'not_found'
  | 'not_installable'
  | 'name_conflict'
  | 'archived_copy'
  | 'failed';

interface BotShareImportRefusal {
  readonly status: 'refused';
  readonly reason: BotShareImportFailureReason;
  readonly message: string;
}

export type SharedBotAddChoice =
  | { readonly kind: 'finish' }
  | { readonly kind: 'open_or_copy'; readonly botId: BotId }
  | { readonly kind: 'copy_only' }
  | { readonly kind: 'add' };

export function sharedBotAddChoice(
  inspection: Pick<
    BotShareImportInspection,
    'pendingImport' | 'existingBotIds' | 'archivedBotIds'
  >,
): SharedBotAddChoice {
  if (inspection.pendingImport) return { kind: 'finish' };
  const existing = inspection.existingBotIds[0];
  if (existing !== undefined) return { kind: 'open_or_copy', botId: existing };
  if (inspection.archivedBotIds.length > 0) return { kind: 'copy_only' };
  return { kind: 'add' };
}

export type BotShareInspectImportResponse =
  | ({ readonly status: 'ready' } & BotShareImportInspection)
  | BotShareImportRefusal;

export interface SharedBotRoutinesConsent {
  readonly contentHash: string;
  readonly routineIds: readonly string[];
}

export interface BotShareImportRequest {
  readonly source: SharedBotSource;
  readonly expectedContentHash: string;
  readonly addAnotherCopy: boolean;
  readonly idempotencyKey: string;
  readonly reviewerDigest?: string | null;
  readonly linkAudience?: 'PUBLIC' | 'TEAM' | 'ORGANIZATION';
  readonly routinesConsent?: SharedBotRoutinesConsent;
  readonly installMissing?: {
    readonly reviewedMissingRefs: readonly string[];
    readonly install: boolean;
  };
  readonly openBotId?: BotId;
}

export type SharedBotPluginInstallFailure =
  | 'occupied'
  | 'not_found'
  | 'ambiguous'
  | 'not_offered'
  | 'install_failed'
  | 'unsupported_source'
  | 'revision_unavailable';

export type SharedBotPluginOutcome =
  | { readonly key: string; readonly outcome: 'installed' | 'kept' }
  | {
      readonly key: string;
      readonly outcome: 'failed';
      readonly reason: SharedBotPluginInstallFailure;
    };

export type BotShareImportResponse =
  | {
      readonly status: 'imported';
      readonly outcome: 'created' | 'existing';
      readonly botId: BotId;
      readonly finishedEarlierAdd: boolean;
      readonly source: SharedBotSource;
      readonly routinesCreated: number;
      readonly pluginOutcomes: readonly SharedBotPluginOutcome[];
    }
  | ({ readonly status: 'changed' } & BotShareImportInspection)
  | ({ readonly status: 'plugins_changed' } & BotShareImportInspection)
  | BotShareImportRefusal;

export interface BotShareApi {
  shareGetState(request: BotShareStateRequest): Promise<BotShareState>;
  shareGetRecord(request: BotShareRecordRequest): Promise<BotShareRecordState>;
  sharePublish(
    request: BotSharePublishRequest | BotShareRetryLinkRequest,
  ): Promise<BotSharePublishResponse>;
  shareStop(request: BotShareStopRequest): Promise<BotShareStopResponse>;
  shareInspectImport(request: {
    source: SharedBotSource;
  }): Promise<BotShareInspectImportResponse>;
  shareImport(request: BotShareImportRequest): Promise<BotShareImportResponse>;
  shareFixLines(request: BotShareFixRequest): Promise<BotShareFixResponse>;
}
