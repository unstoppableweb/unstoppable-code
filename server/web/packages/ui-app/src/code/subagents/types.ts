import type {
  SubagentChangeTotals,
  SubagentNode,
  SubagentRecipient,
} from '@canopy/ui-shared';

export interface SubagentViewerCapabilities {
  readonly stop: boolean;
  readonly messaging: boolean;
  readonly worktreeDetails: boolean;
  readonly nativeInterrupt: boolean;
  readonly openWorkflow: boolean;
  readonly stopWorkflow: boolean;
}

export function subagentHasIsolatedChanges(node: SubagentNode): boolean {
  return (
    node.kind === 'managed' &&
    node.workspace === 'isolated' &&
    node.isolatedRevision !== undefined &&
    node.workspaceDiscarded !== true
  );
}

export type SubagentCommandResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface SubagentRootChatSummary {
  readonly id: string;
  readonly title: string;
  readonly total: number;
  readonly live: number;
  readonly lastActivityAt?: number;
  readonly loading?: boolean;
}

export type SubagentsViewMode = 'tree' | 'list';

export type SubagentChangeTotalsLookup = (
  node: SubagentNode,
) => SubagentChangeTotals | undefined;

export type SubagentTreeLoadState =
  | { readonly status: 'ready' }
  | { readonly status: 'loading' }
  | {
      readonly status: 'error';
      readonly error: string;
      readonly onRetry?: () => void;
    };

export interface SubagentMessageRequest {
  readonly operation: 'follow_up' | 'steer' | 'interrupt';
  readonly message?: string;
  readonly operationId: string;
}

export type SubagentMessageErrorCode =
  | 'parent_unavailable'
  | 'busy'
  | 'not_found'
  | 'discarded'
  | 'invalid_request'
  | 'failed';

export type SubagentMessageResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: SubagentMessageErrorCode;
      readonly error: string;
    };

export type SubagentNativeInterruptErrorCode =
  | 'unsupported'
  | 'not_running'
  | 'not_found'
  | 'failed';

export type SubagentNativeInterruptResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: SubagentNativeInterruptErrorCode;
      readonly error: string;
    };

export type SubagentLineageTarget =
  | { readonly kind: 'root'; readonly id: string; readonly title: string }
  | {
      readonly kind: SubagentNode['kind'];
      readonly id: string;
      readonly title: string;
    };

export type SubagentSendRecipient = SubagentRecipient;
