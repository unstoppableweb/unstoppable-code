import type * as monaco from 'monaco-editor';

const BASE_EDITOR_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions =
  {
    automaticLayout: true,
    fontSize: 12,
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    lineNumbers: 'on',
    glyphMargin: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    detectIndentation: true,
    tabSize: 2,
    insertSpaces: true,
    contextmenu: true,
    stickyScroll: { enabled: false },
  };

const PROSE_LANGUAGES: ReadonlySet<string> = new Set([
  'markdown',
  'mdx',
  'plaintext',
  'latex',
  'bibtex',
]);

const PROSE_EDITOR_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions =
  {
    ...BASE_EDITOR_OPTIONS,
    wordWrap: 'on',
    unicodeHighlight: { ambiguousCharacters: false },
  };

const CODE_EDITOR_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions =
  {
    ...BASE_EDITOR_OPTIONS,
    wordWrap: 'off',
    unicodeHighlight: { ambiguousCharacters: true },
  };

const UNICODE_CODE_LANGUAGES: ReadonlySet<string> = new Set(['lean']);

const UNICODE_CODE_EDITOR_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions =
  {
    ...BASE_EDITOR_OPTIONS,
    wordWrap: 'off',
    unicodeHighlight: { ambiguousCharacters: false },
  };

export function resolveMonacoEditorOptions(
  language: string,
): monaco.editor.IStandaloneEditorConstructionOptions {
  if (PROSE_LANGUAGES.has(language)) return PROSE_EDITOR_OPTIONS;
  if (UNICODE_CODE_LANGUAGES.has(language)) return UNICODE_CODE_EDITOR_OPTIONS;
  return CODE_EDITOR_OPTIONS;
}
