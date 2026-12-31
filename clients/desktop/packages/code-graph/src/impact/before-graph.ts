import {
  beforeCacheIdentity,
  readBeforeCache,
  writeBeforeCache,
} from './before-cache';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { CodeGraphEngine } from '../engine';
import { CodeGraphParserRuntime } from '../parser/runtime';
import { canonicalRelativePath } from '../ids';
import { grammarForPath } from '../grammars/registry';
import { nonCodeExtractorForPath } from '../extract/extractor-registry';
import { readFileAtRef, type ChangedFileRanges } from '../git/diff';
import type { CodeGraphSymbolSummary } from '../store/graph-store';

export const BEFORE_GRAPH_MAX_SCOPED_FILES = 500;

export const BEFORE_GRAPH_TEMP_PREFIX = `code-graph-before-${process.pid}-`;

let sharedBeforeGraphRuntimePromise: Promise<CodeGraphParserRuntime> | null =
  null;

function sharedBeforeGraphRuntime(): Promise<CodeGraphParserRuntime> {
  if (sharedBeforeGraphRuntimePromise === null) {
    sharedBeforeGraphRuntimePromise = CodeGraphParserRuntime.create().catch(
      (error: unknown) => {
        sharedBeforeGraphRuntimePromise = null;
        throw error instanceof Error ? error : new Error(String(error));
      },
    );
  }
  return sharedBeforeGraphRuntimePromise;
}

export interface BeforeGraphResult {
  symbols: Map<string, CodeGraphSymbolSummary>;
  filesBuilt: number;
  filesSkipped: number;
}

function isGraphEligible(relativePath: string): boolean {
  return (
    grammarForPath(relativePath) !== undefined ||
    nonCodeExtractorForPath(relativePath) !== undefined
  );
}

function computeScopedPaths(changes: readonly ChangedFileRanges[]): string[] {
  const scoped = new Set<string>();
  for (const change of changes) {
    if (change.status === 'modified' || change.status === 'deleted') {
      scoped.add(canonicalRelativePath(change.relativePath));
    } else if (
      change.status === 'renamed' &&
      change.previousPath !== undefined
    ) {
      scoped.add(canonicalRelativePath(change.previousPath));
    }
  }
  return Array.from(scoped).filter(isGraphEligible).sort();
}

async function materializeBeforeRefFiles(input: {
  rootPath: string;
  baseRef: string;
  scopedPaths: readonly string[];
  filesRoot: string;
}): Promise<{ filesBuilt: number; filesSkipped: number }> {
  let filesBuilt = 0;
  let filesSkipped = 0;
  for (const relativePath of input.scopedPaths) {
    if (relativePath.split('/').includes('..')) {
      filesSkipped += 1;
      continue;
    }
    const content = await readFileAtRef(
      input.rootPath,
      input.baseRef,
      relativePath,
    );
    if (content === null) {
      filesSkipped += 1;
      continue;
    }
    const destination = path.join(input.filesRoot, relativePath);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, content, 'utf8');
    filesBuilt += 1;
  }
  return { filesBuilt, filesSkipped };
}

export async function buildBeforeGraphForChanges(input: {
  rootPath: string;
  repoId: string;
  baseRef: string;
  changes: readonly ChangedFileRanges[];
  resourcesDir?: string;
  cachePath?: string;
}): Promise<BeforeGraphResult> {
  const scopedPaths = computeScopedPaths(input.changes);
  if (scopedPaths.length > BEFORE_GRAPH_MAX_SCOPED_FILES) {
    throw new Error(
      `before-graph scope of ${scopedPaths.length} files exceeds the ` +
        `${BEFORE_GRAPH_MAX_SCOPED_FILES}-file limit`,
    );
  }
  if (scopedPaths.length === 0) {
    return { symbols: new Map(), filesBuilt: 0, filesSkipped: 0 };
  }

  const identity =
    input.cachePath === undefined
      ? null
      : await beforeCacheIdentity(input, scopedPaths);
  if (identity !== null && input.cachePath !== undefined) {
    const cached = readBeforeCache(input.cachePath, identity.key);
    if (cached !== null) return cached;
  }

  let tmpRoot: string | null = null;
  let engine: CodeGraphEngine | null = null;
  try {
    tmpRoot = await fs.mkdtemp(path.join(tmpdir(), BEFORE_GRAPH_TEMP_PREFIX));
    const filesRoot = path.join(tmpRoot, 'files');
    await fs.mkdir(filesRoot, { recursive: true });
    const { filesBuilt, filesSkipped } = await materializeBeforeRefFiles({
      rootPath: input.rootPath,
      baseRef: identity?.commit ?? input.baseRef,
      scopedPaths,
      filesRoot,
    });
    if (filesBuilt === 0) {
      return { symbols: new Map(), filesBuilt: 0, filesSkipped };
    }

    const openOptions: Parameters<typeof CodeGraphEngine.open>[0] = {
      dbPath: path.join(tmpRoot, 'before.db'),
      repositories: [{ repoId: input.repoId, rootPath: filesRoot }],
    };
    if (input.resourcesDir !== undefined) {
      openOptions.resourcesDir = input.resourcesDir;
    } else {
      openOptions.parserRuntime = await sharedBeforeGraphRuntime();
    }
    engine = await CodeGraphEngine.open(openOptions);
    await engine.buildOrUpdate({ computeDerived: false });

    const symbols = new Map<string, CodeGraphSymbolSummary>();
    for (const symbol of engine.listSymbols(input.repoId)) {
      symbols.set(symbol.qualifiedName, symbol);
    }
    const result = { symbols, filesBuilt, filesSkipped };
    if (
      identity !== null &&
      input.cachePath !== undefined &&
      engine.getStatus().filesWithErrors === 0
    ) {
      writeBeforeCache(input.cachePath, identity.key, result);
    }
    return result;
  } finally {
    if (engine !== null) {
      engine.close();
    }
    if (tmpRoot !== null) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }
}
