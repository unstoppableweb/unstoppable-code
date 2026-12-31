import {
  CANOPY_JSX_SUPPLEMENTAL_QUERY,
  CANOPY_TS_SUPPLEMENTAL_QUERY,
} from '../extract/supplemental-queries';
import {
  CODE_GRAPH_BUILTIN_GRAMMAR_WASM,
  CODE_GRAPH_BUILTIN_TAGS_QUERIES,
  CODE_GRAPH_MARKDOWN_GRAMMARS,
} from './builtin-assets';

export interface CodeGraphGrammarDefinition {
  id: string;
  extensions: readonly string[];
  wasmFile: string;
  tagsFiles: readonly string[];
  inlineQuerySuffix: string;
}

const TS_TAGS_FILES: readonly string[] = [
  CODE_GRAPH_BUILTIN_TAGS_QUERIES.javascript,
  CODE_GRAPH_BUILTIN_TAGS_QUERIES.typescript,
];

export const CODE_GRAPH_GRAMMARS: readonly CodeGraphGrammarDefinition[] = [
  {
    id: 'swift',
    extensions: ['.swift'],
    wasmFile: CODE_GRAPH_BUILTIN_GRAMMAR_WASM.swift,
    tagsFiles: [CODE_GRAPH_BUILTIN_TAGS_QUERIES.swift],
    inlineQuerySuffix: '',
  },
  {
    id: 'typescript',
    extensions: ['.ts', '.mts', '.cts'],
    wasmFile: CODE_GRAPH_BUILTIN_GRAMMAR_WASM.typescript,
    tagsFiles: TS_TAGS_FILES,
    inlineQuerySuffix: CANOPY_TS_SUPPLEMENTAL_QUERY,
  },
  {
    id: 'tsx',
    extensions: ['.tsx'],
    wasmFile: CODE_GRAPH_BUILTIN_GRAMMAR_WASM.tsx,
    tagsFiles: TS_TAGS_FILES,
    inlineQuerySuffix: `${CANOPY_TS_SUPPLEMENTAL_QUERY}${CANOPY_JSX_SUPPLEMENTAL_QUERY}`,
  },
  {
    id: 'javascript',
    extensions: ['.js', '.jsx', '.mjs', '.cjs'],
    wasmFile: CODE_GRAPH_BUILTIN_GRAMMAR_WASM.javascript,
    tagsFiles: [CODE_GRAPH_BUILTIN_TAGS_QUERIES.javascript],
    inlineQuerySuffix: CANOPY_JSX_SUPPLEMENTAL_QUERY,
  },
];

export const CODE_GRAPH_SOURCE_EXTENSIONS: readonly string[] =
  CODE_GRAPH_GRAMMARS.flatMap((grammar) => grammar.extensions);

export { CODE_GRAPH_MARKDOWN_GRAMMARS };

export function grammarForPath(
  relativePath: string,
): CodeGraphGrammarDefinition | undefined {
  const lower = relativePath.toLowerCase();
  return CODE_GRAPH_GRAMMARS.find((grammar) =>
    grammar.extensions.some((extension) => lower.endsWith(extension)),
  );
}

export interface CodeGraphEffectiveGrammar {
  definition: CodeGraphGrammarDefinition;
  origin: 'builtin' | 'custom';
}

export function mergeEffectiveGrammars(
  customGrammars: readonly CodeGraphGrammarDefinition[],
): CodeGraphEffectiveGrammar[] {
  const effective: CodeGraphEffectiveGrammar[] = CODE_GRAPH_GRAMMARS.map(
    (definition) => ({ definition, origin: 'builtin' }),
  );
  for (const definition of customGrammars) {
    effective.push({ definition, origin: 'custom' });
  }
  return effective;
}

export function effectiveGrammarForPath(
  effective: readonly CodeGraphEffectiveGrammar[],
  relativePath: string,
): CodeGraphEffectiveGrammar | undefined {
  const lower = relativePath.toLowerCase();
  return effective.find((grammar) =>
    grammar.definition.extensions.some((extension) =>
      lower.endsWith(extension),
    ),
  );
}
