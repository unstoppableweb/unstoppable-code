import type { BrowserProfileSelection } from '../browser-profiles';

export type BrowserDrawerTabId = 'terminal' | 'browser';

export type BrowserConsoleLevel =
  | 'log'
  | 'info'
  | 'warning'
  | 'error'
  | 'debug';

export interface BrowserJavaScriptDialogResponse {
  accept: boolean;
  promptText?: string;
}

export type BrowserMouseButton = 'left' | 'right' | 'middle';
export type BrowserKeyModifier = 'Alt' | 'Control' | 'Meta' | 'Shift';
export type BrowserWaitForState =
  | 'visible'
  | 'hidden'
  | 'attached'
  | 'detached';
export type BrowserLoadState = 'load' | 'domcontentloaded' | 'network_idle';
export type BrowserScrollDirection = 'down' | 'up' | 'left' | 'right';

export type BrowserElementTarget =
  | { ref: string; locator?: never; frame?: never }
  | { locator: string; frame?: string; ref?: never };

export interface BrowserNoElementTarget {
  ref?: never;
  locator?: never;
  frame?: never;
}

export type BrowserFileInputTarget =
  | (BrowserElementTarget & { chooserId?: never })
  | (BrowserNoElementTarget & { chooserId: string });

export type BrowserOptionChoice =
  | { values: string[]; labels?: never; indexes?: never }
  | { labels: string[]; values?: never; indexes?: never }
  | { indexes: number[]; values?: never; labels?: never };

export type BrowserDragDestination =
  | (BrowserElementTarget & { x?: never; y?: never; dx?: never; dy?: never })
  | (BrowserNoElementTarget & { x: number; y: number; dx?: never; dy?: never })
  | (BrowserNoElementTarget & { dx: number; dy: number; x?: never; y?: never });

export type BrowserScrollMode =
  | ((BrowserElementTarget | BrowserNoElementTarget) & {
      direction: BrowserScrollDirection;
      pages?: number;
      pixels?: never;
      intoView?: never;
      toText?: never;
    })
  | ((BrowserElementTarget | BrowserNoElementTarget) & {
      direction: BrowserScrollDirection;
      pixels: number;
      pages?: never;
      intoView?: never;
      toText?: never;
    })
  | (BrowserElementTarget & {
      intoView: true;
      direction?: never;
      pages?: never;
      pixels?: never;
      toText?: never;
    })
  | {
      toText: string;
      frame?: string;
      ref?: never;
      locator?: never;
      direction?: never;
      pages?: never;
      pixels?: never;
      intoView?: never;
    };

export interface BrowserActionCommonFields {
  actionId?: string;
  timeoutMs?: number;
}

export type BrowserAutomationCommand =
  | (BrowserActionCommonFields & {
      kind: 'click';
      ref?: string;
      locator?: string;
      frame?: string;
      x?: number;
      y?: number;
      button?: BrowserMouseButton;
      clickCount?: number;
      modifiers?: BrowserKeyModifier[];
      position?: { x: number; y: number };
      force?: boolean;
      dialogResponse?: BrowserJavaScriptDialogResponse;
    })
  | (BrowserActionCommonFields & {
      kind: 'fill';
      ref?: string;
      locator?: string;
      frame?: string;
      text: string;
    })
  | (BrowserActionCommonFields & {
      kind: 'press';
      key: string;
      ref?: string;
      locator?: string;
      frame?: string;
      dialogResponse?: BrowserJavaScriptDialogResponse;
    })
  | (BrowserActionCommonFields & {
      kind: 'focus';
      ref?: string;
      locator?: string;
      frame?: string;
    })
  | (BrowserActionCommonFields & {
      kind: 'wait_for';
      locator?: string;
      frame?: string;
      text?: string;
      state?: BrowserWaitForState;
      url?: string;
      loadState?: BrowserLoadState;
      download?: { downloadId?: string };
      upload?: { uploadId: string };
    })
  | (BrowserActionCommonFields & { kind: 'hover' } & (
        | (BrowserElementTarget & { x?: never; y?: never })
        | (BrowserNoElementTarget & { x: number; y: number })
      ))
  | (BrowserActionCommonFields & { kind: 'scroll' } & BrowserScrollMode)
  | (BrowserActionCommonFields & {
      kind: 'drag';
      from: BrowserElementTarget;
      to: BrowserDragDestination;
      steps?: number;
      modifiers?: BrowserKeyModifier[];
    })
  | (BrowserActionCommonFields &
      BrowserElementTarget & {
        kind: 'set_checked';
        checked: boolean;
      })
  | (BrowserActionCommonFields &
      BrowserElementTarget &
      BrowserOptionChoice & {
        kind: 'select_option';
        searchText?: string;
      })
  | (BrowserActionCommonFields &
      BrowserFileInputTarget & {
        kind: 'upload_files';
        files: BrowserUploadSource[];
      })
  | (BrowserActionCommonFields &
      BrowserElementTarget & {
        kind: 'drop_files';
        files: BrowserUploadSource[];
      })
  | (Pick<BrowserActionCommonFields, 'actionId'> &
      BrowserFileInputTarget & {
        kind: 'request_files';
        purpose?: string;
      })
  | (BrowserActionCommonFields &
      (BrowserElementTarget | BrowserNoElementTarget) & {
        kind: 'type';
        text: string;
        delayMs?: number;
      })
  | {
      kind: 'inspect';
      ref?: string;
      locator?: string;
      frame?: string;
      x?: number;
      y?: number;
    };

export type BrowserTransferStatus =
  | 'in_progress'
  | 'paused'
  | 'complete'
  | 'cancelled'
  | 'interrupted'
  | 'failed';

export type BrowserUploadSource =
  | { path: string; downloadId?: never; attachmentId?: never }
  | { downloadId: string; path?: never; attachmentId?: never }
  | {
      attachmentId: string;
      path?: never;
      downloadId?: never;
    };

export type BrowserPdfPaperFormat =
  | 'letter'
  | 'legal'
  | 'a4'
  | 'a3'
  | 'tabloid';

export interface BrowserSavePdfRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  fileName?: string;
  landscape?: boolean;
  printBackground?: boolean;
  scale?: number;
  paperFormat?: BrowserPdfPaperFormat;
  pageRanges?: string;
  displayHeaderFooter?: boolean;
  actionId?: string;
  timeoutMs?: number;
}

export interface BrowserProfileSwitchRequest {
  operationId: string;
  browserId: string;
  expectedRuntimeGeneration: number;
  selection: BrowserProfileSelection;
  mode: 'replace' | 'new-tab';
}

export const BROWSER_PAGE_READ_LIMITS = Object.freeze({
  textCharacters: 2_000,
  attributeCharacters: 1_000,
  resultCharacters: 30_000,
  defaultItems: 25,
  maxItems: 100,
  maxAttributes: 8,
  maxFields: 8,
});

export interface BrowserReadElementsFieldRequest {
  locator: string;
  attributes?: string[];
}

export interface BrowserReadElementsRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  locator: string;
  frame?: string;
  attributes?: string[];
  fields?: Record<string, BrowserReadElementsFieldRequest>;
  offset?: number;
  limit?: number;
}

export interface BrowserReadElementContent {
  text: string;
  textTruncated?: true;
  attributes?: Record<string, string>;
  attributesTruncated?: string[];
}

export interface BrowserReadElementsMissingField {
  missing: true;
}

export type BrowserReadElementsField =
  | (BrowserReadElementContent & {
      matchCount?: number;
    })
  | BrowserReadElementsMissingField;

export interface BrowserReadElementsItem extends BrowserReadElementContent {
  index: number;
  frameRef?: string;
  baseUrl?: string;
  baseQueryRemoved?: true;
  fields?: Record<string, BrowserReadElementsField>;
}

export interface BrowserReadElementsResponse {
  browserId: string;
  runtimeGeneration?: number;
  url: string;
  title: string;
  capturedAt: string;
  offset: number;
  limit: number;
  total: number;
  returned: number;
  truncated: boolean;
  nextOffset?: number;
  stoppedBy?: 'limit' | 'size';
  items: BrowserReadElementsItem[];
}

export function browserReadElementsRequestFields(
  fields:
    | Record<string, string | { locator: string; attributes?: string[] }>
    | undefined,
): Record<string, BrowserReadElementsFieldRequest> | undefined {
  if (fields === undefined) return undefined;
  const normalized: Record<string, BrowserReadElementsFieldRequest> = {};
  for (const [name, field] of Object.entries(fields)) {
    normalized[name] =
      typeof field === 'string'
        ? { locator: field }
        : {
            locator: field.locator,
            ...(field.attributes === undefined
              ? {}
              : { attributes: field.attributes }),
          };
  }
  return normalized;
}
