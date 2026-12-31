import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type * as WebTreeSitterModule from 'web-tree-sitter';
import { getDefaultCodeGraphResourcesDir } from '../resources';
import { loadRequiredNodeModule } from '../node-module-loader';
import {
  CODE_GRAPH_GRAMMARS,
  CODE_GRAPH_MARKDOWN_GRAMMARS,
  type CodeGraphGrammarDefinition,
} from '../grammars/registry';

type Language = InstanceType<typeof WebTreeSitterModule.Language>;
type Parser = InstanceType<typeof WebTreeSitterModule.Parser>;
type Query = InstanceType<typeof WebTreeSitterModule.Query>;
type Tree = InstanceType<typeof WebTreeSitterModule.Tree>;

export type Range = WebTreeSitterModule.Range;
export type ParseOptions = WebTreeSitterModule.ParseOptions;

function isWebTreeSitterModule(
  value: unknown,
): value is typeof WebTreeSitterModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'Language' in value &&
    'Parser' in value &&
    'Query' in value
  );
}

interface WebTreeSitterRuntime {
  Language: typeof WebTreeSitterModule.Language;
  Parser: typeof WebTreeSitterModule.Parser;
  Query: typeof WebTreeSitterModule.Query;
}

let cachedWebTreeSitter: WebTreeSitterRuntime | null = null;

function getWebTreeSitter(): WebTreeSitterRuntime {
  if (cachedWebTreeSitter === null) {
    const mod = loadRequiredNodeModule<typeof WebTreeSitterModule>({
      moduleId: 'web-tree-sitter',
      requireFrom: __filename,
      validate: isWebTreeSitterModule,
    });
    cachedWebTreeSitter = {
      Language: mod.Language,
      Parser: mod.Parser,
      Query: mod.Query,
    };
  }
  return cachedWebTreeSitter;
}

export interface LoadedCodeGraphGrammar {
  definition: CodeGraphGrammarDefinition;
  language: Language;
  tagsQuery: Query;
  abiVersion: number;
}

export interface LoadedMarkdownGrammar {
  language: Language;
  abiVersion: number;
}

let parserInitPromise: Promise<void> | null = null;
let parserInitResourcesDir: string | null = null;

function ensureParserInit(resourcesDir: string): Promise<void> {
  if (parserInitPromise !== null) {
    if (
      parserInitResourcesDir !== null &&
      parserInitResourcesDir !== resourcesDir
    ) {
      throw new Error(
        `CodeGraphParserRuntime is already initialized with resourcesDir "${parserInitResourcesDir}"; ` +
          `cannot reinitialize with a different dir "${resourcesDir}" (web-tree-sitter's WASM runtime is a process-global singleton).`,
      );
    }
    return parserInitPromise;
  }
  parserInitResourcesDir = resourcesDir;
  const { Parser } = getWebTreeSitter();
  const initPromise = Parser.init({
    locateFile: (scriptName: string): string =>
      path.join(resourcesDir, 'runtime', scriptName),
  }).catch((error: unknown) => {
    parserInitPromise = null;
    parserInitResourcesDir = null;
    throw error instanceof Error ? error : new Error(String(error));
  });
  parserInitPromise = initPromise;
  return initPromise;
}

export class CodeGraphParserRuntime {
  private readonly grammars = new Map<string, LoadedCodeGraphGrammar>();
  private readonly activeCustomGrammars = new Map<
    string,
    LoadedCodeGraphGrammar
  >();
  private markdownGrammars: {
    block: LoadedMarkdownGrammar;
    inline: LoadedMarkdownGrammar;
  } | null = null;
  private readonly pendingGrammars = new Map<
    string,
    Promise<LoadedCodeGraphGrammar>
  >();
  private pendingMarkdownGrammars: Promise<{
    block: LoadedMarkdownGrammar;
    inline: LoadedMarkdownGrammar;
  }> | null = null;

  private constructor(private readonly resourcesDir: string) {}

  public static async create(
    resourcesDir: string = getDefaultCodeGraphResourcesDir(),
  ): Promise<CodeGraphParserRuntime> {
    await ensureParserInit(resourcesDir);
    return new CodeGraphParserRuntime(resourcesDir);
  }

  public async getGrammar(id: string): Promise<LoadedCodeGraphGrammar> {
    const definition = CODE_GRAPH_GRAMMARS.find((grammar) => grammar.id === id);
    if (definition === undefined) {
      throw new Error(`Unknown code-graph grammar id: ${id}`);
    }
    return this.loadTagsGrammar({
      definition,
      wasmPath: path.join(this.resourcesDir, definition.wasmFile),
      tagsPaths: definition.tagsFiles.map((tagsFile) =>
        path.join(this.resourcesDir, tagsFile),
      ),
      probeTagsFilesIndividually: false,
      contentSensitiveCacheKey: false,
    });
  }

  public async getCustomGrammar(
    definition: CodeGraphGrammarDefinition,
    captured?: { wasmBytes: Buffer; tagsSources: readonly string[] },
  ): Promise<LoadedCodeGraphGrammar> {
    const definitionKey = [
      definition.id,
      definition.wasmFile,
      ...definition.tagsFiles,
    ].join('\n');
    const loaded = await this.loadTagsGrammar({
      definition,
      wasmPath: definition.wasmFile,
      tagsPaths: [...definition.tagsFiles],
      probeTagsFilesIndividually: true,
      contentSensitiveCacheKey: true,
      captured,
    });
    this.activeCustomGrammars.set(definitionKey, loaded);
    return loaded;
  }

  public async getResolvedCustomGrammar(
    definition: CodeGraphGrammarDefinition,
  ): Promise<LoadedCodeGraphGrammar> {
    const definitionKey = [
      definition.id,
      definition.wasmFile,
      ...definition.tagsFiles,
    ].join('\n');
    return (
      this.activeCustomGrammars.get(definitionKey) ??
      this.getCustomGrammar(definition)
    );
  }

  private async loadTagsGrammar(input: {
    definition: CodeGraphGrammarDefinition;
    wasmPath: string;
    tagsPaths: string[];
    probeTagsFilesIndividually: boolean;
    contentSensitiveCacheKey: boolean;
    captured?: { wasmBytes: Buffer; tagsSources: readonly string[] };
  }): Promise<LoadedCodeGraphGrammar> {
    const { definition, wasmPath, tagsPaths } = input;
    let wasmBytes: Buffer | undefined = input.captured?.wasmBytes;
    let tagsSources: string[] | undefined = input.captured?.tagsSources.slice();
    let contentFingerprint: string | undefined;
    if (input.contentSensitiveCacheKey) {
      wasmBytes ??= readFileSync(wasmPath);
      tagsSources ??= tagsPaths.map((tagsPath) =>
        readFileSync(tagsPath, 'utf8'),
      );
      const hash = createHash('sha256');
      hash.update(wasmBytes);
      for (let i = 0; i < tagsPaths.length; i += 1) {
        hash.update('\0');
        hash.update(tagsPaths[i]);
        hash.update('\0');
        hash.update(tagsSources[i]);
      }
      contentFingerprint = hash.digest('hex');
    }
    const cacheKey = [
      definition.id,
      wasmPath,
      ...tagsPaths,
      ...(contentFingerprint === undefined ? [] : [contentFingerprint]),
    ].join('\n');
    const cached = this.grammars.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const pending = this.pendingGrammars.get(cacheKey);
    if (pending !== undefined) return pending;
    const loading = this.compileTagsGrammar({
      ...input,
      cacheKey,
      wasmBytes,
      tagsSources,
    });
    this.pendingGrammars.set(cacheKey, loading);
    try {
      return await loading;
    } finally {
      this.pendingGrammars.delete(cacheKey);
    }
  }

  private async compileTagsGrammar(input: {
    definition: CodeGraphGrammarDefinition;
    wasmPath: string;
    tagsPaths: string[];
    probeTagsFilesIndividually: boolean;
    cacheKey: string;
    wasmBytes: Buffer | undefined;
    tagsSources: string[] | undefined;
  }): Promise<LoadedCodeGraphGrammar> {
    const { definition, wasmPath, tagsPaths, cacheKey } = input;
    let { wasmBytes, tagsSources } = input;
    const { Language, Query } = getWebTreeSitter();
    let language: Language;
    try {
      wasmBytes ??= readFileSync(wasmPath);
      language = await Language.load(wasmBytes);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to load grammar wasm for "${definition.id}" (${definition.wasmFile}); check grammar ABI compatibility: ${reason}`,
      );
    }
    tagsSources ??= tagsPaths.map((tagsPath) => readFileSync(tagsPath, 'utf8'));
    if (input.probeTagsFilesIndividually) {
      for (let i = 0; i < tagsPaths.length; i += 1) {
        let probe: Query | undefined;
        try {
          probe = new Query(language, tagsSources[i]);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(
            `tags query "${definition.tagsFiles[i]}" failed to compile against grammar "${definition.id}" (abi ${language.abiVersion}): ${reason}`,
          );
        } finally {
          if (probe !== undefined) {
            probe.delete();
          }
        }
      }
    }
    const querySource = tagsSources
      .concat(
        definition.inlineQuerySuffix === ''
          ? []
          : [definition.inlineQuerySuffix],
      )
      .join('\n');
    const loaded: LoadedCodeGraphGrammar = {
      definition,
      language,
      tagsQuery: new Query(language, querySource),
      abiVersion: language.abiVersion,
    };
    this.grammars.set(cacheKey, loaded);
    return loaded;
  }

  public async getMarkdownGrammars(): Promise<{
    block: LoadedMarkdownGrammar;
    inline: LoadedMarkdownGrammar;
  }> {
    if (this.markdownGrammars !== null) {
      return this.markdownGrammars;
    }
    if (this.pendingMarkdownGrammars !== null)
      return this.pendingMarkdownGrammars;
    const loading = this.loadMarkdownGrammars();
    this.pendingMarkdownGrammars = loading;
    try {
      return await loading;
    } finally {
      this.pendingMarkdownGrammars = null;
    }
  }

  private async loadMarkdownGrammars(): Promise<{
    block: LoadedMarkdownGrammar;
    inline: LoadedMarkdownGrammar;
  }> {
    const { Language } = getWebTreeSitter();
    const loadOne = async (
      id: 'block' | 'inline',
      wasmFile: string,
    ): Promise<LoadedMarkdownGrammar> => {
      try {
        const wasmBytes = readFileSync(path.join(this.resourcesDir, wasmFile));
        const language = await Language.load(wasmBytes);
        return { language, abiVersion: language.abiVersion };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to load markdown "${id}" grammar wasm (${wasmFile}); check grammar ABI compatibility: ${reason}`,
        );
      }
    };
    const [block, inline] = await Promise.all([
      loadOne('block', CODE_GRAPH_MARKDOWN_GRAMMARS.block),
      loadOne('inline', CODE_GRAPH_MARKDOWN_GRAMMARS.inline),
    ]);
    const loaded = { block, inline };
    this.markdownGrammars = loaded;
    return loaded;
  }

  public withParser<T>(
    grammar: LoadedCodeGraphGrammar,
    fn: (parser: Parser) => T,
  ): T {
    return this.withParserForLanguage(grammar.language, fn);
  }

  public withParserForLanguage<T>(
    language: Language,
    fn: (parser: Parser) => T,
  ): T {
    const { Parser } = getWebTreeSitter();
    const parser = new Parser();
    try {
      parser.setLanguage(language);
      return fn(parser);
    } finally {
      parser.delete();
    }
  }

  public withTree<T>(
    parser: Parser,
    source: string,
    fn: (tree: Tree | null) => T,
  ): T {
    return this.withTreeOptions(parser, source, undefined, fn);
  }

  public withTreeOptions<T>(
    parser: Parser,
    source: string,
    options: ParseOptions | undefined,
    fn: (tree: Tree | null) => T,
  ): T {
    const tree = parser.parse(source, null, options);
    try {
      return fn(tree);
    } finally {
      if (tree !== null) {
        tree.delete();
      }
    }
  }

  public dispose(): void {
    for (const grammar of Array.from(this.grammars.values())) {
      grammar.tagsQuery.delete();
    }
    this.grammars.clear();
    this.activeCustomGrammars.clear();
    this.markdownGrammars = null;
  }
}
