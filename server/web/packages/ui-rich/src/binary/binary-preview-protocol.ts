export const BINARY_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
export const BINARY_PREVIEW_REQUEST_TIMEOUT_MS = 30_000;

export const SQLITE_TABLES_MAX = 500;
export const SQLITE_PAGE_ROWS = 100;
export const SQLITE_COLUMNS_MAX = 100;
export const SQLITE_CELL_TEXT_MAX_CHARS = 1_000;

export const ARCHIVE_ENTRIES_MAX = 10_000;
export const ARCHIVE_EXPANDED_MAX_BYTES = 100 * 1024 * 1024;
export const ARCHIVE_EXPANSION_MAX_RATIO = 100;
export const ARCHIVE_ENTRY_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;
export const ARCHIVE_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;
export const ARCHIVE_IMAGE_MAX_PIXELS = 40_000_000;

export type BinaryPreviewRefusalCode =
  | 'not-sqlite'
  | 'not-archive'
  | 'damaged'
  | 'too-large'
  | 'unsupported'
  | 'unavailable';

export class BinaryPreviewRefusal extends Error {
  readonly code: BinaryPreviewRefusalCode;

  constructor(code: BinaryPreviewRefusalCode) {
    super(`Binary preview refused: ${code}.`);
    this.name = 'BinaryPreviewRefusal';
    this.code = code;
  }
}

export interface SqliteColumnSummary {
  readonly name: string;
  readonly type: string;
  readonly primaryKey: boolean;
}

export interface SqliteTableSummary {
  readonly name: string;
  readonly rowCount: number | null;
  readonly columns: readonly SqliteColumnSummary[];
  readonly note: 'virtual-table' | 'unsupported-schema' | 'damaged' | null;
}

export type SqliteCell =
  | { readonly kind: 'null' }
  | { readonly kind: 'integer'; readonly text: string }
  | { readonly kind: 'real'; readonly text: string }
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly truncated: boolean;
    }
  | { readonly kind: 'blob'; readonly size: number };

export interface SqliteRowsPage {
  readonly kind: 'rows';
  readonly table: string;
  readonly page: number;
  readonly columns: readonly SqliteColumnSummary[];
  readonly rows: readonly (readonly SqliteCell[])[];
}

export interface SqliteOpenResult {
  readonly kind: 'sqlite';
  readonly tables: readonly SqliteTableSummary[];
  readonly tableCount: number;
}

export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz' | 'gzip';

export interface ArchiveEntrySummary {
  readonly path: string;
  readonly size: number | null;
  readonly directory: boolean;
  readonly link: string | null;
  readonly modified: string | null;
  readonly unavailable:
    | 'encrypted'
    | 'unsupported-method'
    | 'link'
    | 'sparse'
    | 'special'
    | null;
}

export interface ArchiveOpenResult {
  readonly kind: 'archive';
  readonly format: ArchiveFormat;
  readonly entries: readonly ArchiveEntrySummary[];
}

export type ArchiveEntryPreview =
  | {
      readonly type: 'text';
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly type: 'image';
      readonly bytes: ArrayBuffer;
      readonly mediaType: string;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly type: 'none';
      readonly reason:
        | 'not-text'
        | 'svg'
        | 'image-too-large'
        | 'image-unreadable';
    };

export interface ArchiveEntryResult {
  readonly kind: 'entry';
  readonly index: number;
  readonly preview: ArchiveEntryPreview;
}

export type BinaryPreviewRequestBody =
  | {
      readonly type: 'open';
      readonly kind: 'sqlite';
      readonly bytes: ArrayBuffer;
    }
  | {
      readonly type: 'open';
      readonly kind: 'archive';
      readonly bytes: ArrayBuffer;
      readonly name: string;
    }
  | { readonly type: 'rows'; readonly table: string; readonly page: number }
  | { readonly type: 'entry'; readonly index: number };

export type BinaryPreviewRequest = BinaryPreviewRequestBody & {
  readonly id: number;
};

export type BinaryPreviewResult =
  | SqliteOpenResult
  | SqliteRowsPage
  | ArchiveOpenResult
  | ArchiveEntryResult;

export interface BinaryPreviewDefect {
  readonly name?: string;
  readonly code?: string;
}

export type BinaryPreviewResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result: BinaryPreviewResult;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly refusal: BinaryPreviewRefusalCode | null;
      readonly defect: BinaryPreviewDefect;
    };
