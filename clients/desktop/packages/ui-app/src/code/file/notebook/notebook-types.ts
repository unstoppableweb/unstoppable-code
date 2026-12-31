export type NotebookMimeBundle = Readonly<Record<string, string>>;

export type NotebookOutput =
  | {
      readonly outputType: 'stream';
      readonly name: 'stdout' | 'stderr';
      readonly text: string;
    }
  | {
      readonly outputType: 'error';
      readonly ename: string;
      readonly evalue: string;
      readonly traceback: string;
    }
  | {
      readonly outputType: 'execute_result';
      readonly executionCount: number | null;
      readonly data: NotebookMimeBundle;
    }
  | {
      readonly outputType: 'display_data';
      readonly data: NotebookMimeBundle;
    };

export type NotebookCell =
  | {
      readonly cellType: 'markdown';
      readonly source: string;
      readonly attachments?: ReadonlyMap<string, string>;
    }
  | { readonly cellType: 'raw'; readonly source: string }
  | {
      readonly cellType: 'code';
      readonly source: string;
      readonly executionCount: number | null;
      readonly outputs: readonly NotebookOutput[];
    };

export interface ParsedNotebook {
  readonly language: string | null;
  readonly cells: readonly NotebookCell[];
}

export type NotebookParseFailure =
  | 'invalid-json'
  | 'unsupported-version'
  | 'invalid-structure';

export type NotebookParseResult =
  | { readonly status: 'ok'; readonly notebook: ParsedNotebook }
  | { readonly status: 'failed'; readonly reason: NotebookParseFailure };
