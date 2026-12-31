export interface TranscriptReadSource {
  readonly scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly archivedContainerId?: string;
  readonly standaloneHistory?: true;
}

export interface DelegationReadTarget {
  readonly kind: 'delegation';
  readonly chatId: string;
  readonly delegationId: string;
  readonly runGeneration: number;
}

export interface PrimaryReadTarget {
  readonly kind: 'primary';
  readonly chatId: string;
}

export type TranscriptContentField =
  | 'output'
  | 'input'
  | 'text'
  | 'partialText'
  | 'finalText';

export interface PortableChildRow {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly timestamp: number;
  readonly truncated?: true;
  readonly blocksPaged?: { readonly blockCount: number };
  readonly row: unknown;
}

export interface DelegationPage {
  readonly rows: readonly PortableChildRow[];
  readonly cursor?: string;
  readonly transcriptRevision: number;
  readonly runTruncated?: true;
}

export interface DelegationPageRequest extends TranscriptReadSource {
  readonly target: DelegationReadTarget;
  readonly cursor?: string;
}

export interface TranscriptContentRange {
  readonly text: string;
  readonly nextOffset?: number;
  readonly byteLength: number;
}

export interface TranscriptContentRequest extends TranscriptReadSource {
  readonly target: DelegationReadTarget | PrimaryReadTarget;
  readonly messageId: string;
  readonly blockOrdinal: number;
  readonly field: TranscriptContentField;
  readonly fieldSource?: 'logical';
  readonly offset: number;
  readonly limit: number;
}

export type TranscriptBlockEntry =
  | {
      readonly kind: 'block';
      readonly ordinal: number;
      readonly block: unknown;
    }
  | {
      readonly kind: 'preview';
      readonly ordinal: number;
      readonly block: unknown;
      readonly omittedFields: readonly TranscriptContentField[];
    }
  | {
      readonly kind: 'notice';
      readonly ordinal: number;
      readonly reason: 'unsupported' | 'tooLarge';
      readonly blockType?: string;
    };

export interface DelegationBlocksPage {
  readonly messageId: string;
  readonly firstBlockOrdinal: number;
  readonly entries: readonly TranscriptBlockEntry[];
  readonly blockCount: number;
  readonly cursor?: string;
  readonly nextBlockOrdinal?: number;
  readonly transcriptRevision: number;
  readonly runTruncated?: true;
}

export interface DelegationBlocksRequest extends TranscriptReadSource {
  readonly target: DelegationReadTarget;
  readonly messageId: string;
  readonly firstBlockOrdinal?: number;
  readonly cursor?: string;
  readonly limit: number;
}

export type TranscriptReadResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly kind: 'stale' | 'unavailable' | 'failed' | 'cancelled';
      readonly reason?: string;
    };

export interface TranscriptReadClient {
  delegationPage(
    request: DelegationPageRequest,
    signal: AbortSignal,
  ): Promise<TranscriptReadResult<DelegationPage>>;
  content(
    request: TranscriptContentRequest,
    signal: AbortSignal,
  ): Promise<TranscriptReadResult<TranscriptContentRange>>;
  blocks(
    request: DelegationBlocksRequest,
    signal: AbortSignal,
  ): Promise<TranscriptReadResult<DelegationBlocksPage>>;
}
