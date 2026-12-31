// Imported by build and release scripts under plain Node: no imports.

export const CODE_GRAPH_BUILTIN_GRAMMAR_WASM = Object.freeze({
  swift: 'grammars/tree-sitter-swift.wasm',
  typescript: 'grammars/tree-sitter-typescript.wasm',
  tsx: 'grammars/tree-sitter-tsx.wasm',
  javascript: 'grammars/tree-sitter-javascript.wasm',
} as const);

export const CODE_GRAPH_BUILTIN_TAGS_QUERIES = Object.freeze({
  swift: 'queries/swift.tags.scm',
  javascript: 'queries/javascript.tags.scm',
  typescript: 'queries/typescript.tags.scm',
} as const);

export const CODE_GRAPH_MARKDOWN_GRAMMARS = Object.freeze({
  block: 'grammars/tree-sitter-markdown.wasm',
  inline: 'grammars/tree-sitter-markdown-inline.wasm',
} as const);

export const CODE_GRAPH_REQUIRED_RESOURCES = Object.freeze([
  'resources/code-graph/manifest.json',
  'resources/code-graph/runtime/web-tree-sitter.wasm',
  ...[
    ...Object.values(CODE_GRAPH_BUILTIN_GRAMMAR_WASM),
    ...Object.values(CODE_GRAPH_MARKDOWN_GRAMMARS),
    ...Object.values(CODE_GRAPH_BUILTIN_TAGS_QUERIES),
  ].map((file) => `resources/code-graph/${file}`),
]);
