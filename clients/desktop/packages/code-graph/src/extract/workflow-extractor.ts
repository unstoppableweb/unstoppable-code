import { load } from 'js-yaml';
import type {
  CodeGraphEdgeRecord,
  CodeGraphFileFacts,
  CodeGraphFileRecord,
  CodeGraphSymbolRecord,
} from '../types/code-graph';
import { edgeRowId, fileRowId, symbolQualifiedName, symbolRowId } from '../ids';
import { isRecord } from '../store/database';
import type { NonCodeExtractorInput } from './extractor-registry';
import { buildFileSymbol, countNewlinesBefore } from './manifest-extractors';

const MAX_JOBS_PER_FILE = 100;
const MAX_USES_EDGES_PER_FILE = 200;

function isNonArrayRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

function basenameOf(relativePath: string): string {
  return relativePath.split('/').pop() ?? relativePath;
}

function lineCountOf(source: string): number {
  return Math.max(1, source.split('\n').length);
}

function parseWorkflowYamlOrThrow(
  source: string,
  relativePath: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = load(source);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse YAML in "${relativePath}": ${message}`);
  }
  if (!isNonArrayRecord(parsed)) {
    throw new Error(
      `Expected a mapping at the root of workflow "${relativePath}" (got ${typeof parsed})`,
    );
  }
  return parsed;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface LineCursor {
  index: number;
}

function advanceToKeyLine(
  source: string,
  cursor: LineCursor,
  key: string,
  indentation: 'root' | 'any',
): number {
  const escapedKey = escapeRegExp(key);
  const pattern =
    indentation === 'root'
      ? new RegExp(`^(['"]?)${escapedKey}\\1[ \\t]*:`, 'gm')
      : new RegExp(`^[ \\t]*(-[ \\t]+)?(['"]?)${escapedKey}\\2[ \\t]*:`, 'gm');
  pattern.lastIndex = cursor.index;
  const match = pattern.exec(source);
  if (match === null) {
    return countNewlinesBefore(source, cursor.index) + 1;
  }
  cursor.index = match.index + match[0].length;
  return countNewlinesBefore(source, match.index) + 1;
}

interface JobStepUsage {
  stepIndex: number;
  uses: string;
}

function collectStepUsages(stepsValue: unknown): JobStepUsage[] {
  if (!Array.isArray(stepsValue)) {
    return [];
  }
  const usages: JobStepUsage[] = [];
  let stepIndex = 0;
  for (const step of stepsValue) {
    if (isNonArrayRecord(step)) {
      const usesValue = step.uses;
      if (typeof usesValue === 'string') {
        usages.push({ stepIndex, uses: usesValue });
      }
    }
    stepIndex += 1;
  }
  return usages;
}

interface PendingJob {
  id: string;
  steps: JobStepUsage[];
}

function collectJobs(jobsValue: unknown): PendingJob[] {
  if (!isNonArrayRecord(jobsValue)) {
    return [];
  }
  const jobs: PendingJob[] = [];
  for (const [id, jobValue] of Object.entries(jobsValue)) {
    const steps = isNonArrayRecord(jobValue)
      ? collectStepUsages(jobValue.steps)
      : [];
    jobs.push({ id, steps });
  }
  return jobs;
}

function buildFileRecord(
  input: NonCodeExtractorInput,
  languageId: string,
): CodeGraphFileRecord {
  return {
    id: fileRowId(input.repoId, input.relativePath),
    repositoryId: input.repoId,
    relativePath: input.relativePath,
    absolutePath: input.absolutePath,
    language: languageId,
    contentHash: input.contentHash,
    sizeBytes: input.sizeBytes,
    mtimeNs: input.mtimeNs,
    lineCount: lineCountOf(input.source),
    grammarId: languageId,
    grammarAbi: null,
    parseStatus: 'parsed',
    hasErrors: false,
    updatedAt: Date.now(),
  };
}

function containsEdge(
  repoId: string,
  fileId: string,
  sourceSymbolId: string,
  targetSymbol: CodeGraphSymbolRecord,
): CodeGraphEdgeRecord {
  return {
    id: edgeRowId({
      repoId,
      kind: 'CONTAINS',
      sourceId: sourceSymbolId,
      target: targetSymbol.id,
      line: targetSymbol.lineStart,
    }),
    repositoryId: repoId,
    kind: 'CONTAINS',
    sourceSymbolId,
    targetSymbolId: targetSymbol.id,
    sourceFileId: fileId,
    targetRef: null,
    line: targetSymbol.lineStart,
    confidenceTier: 'EXTRACTED',
    confidenceScore: 1.0,
    resolverId: null,
    evidence: {},
  };
}

export function extractWorkflowFacts(
  input: NonCodeExtractorInput,
): CodeGraphFileFacts {
  const fileId = fileRowId(input.repoId, input.relativePath);
  const fileSymbol = buildFileSymbol(input);
  const root = parseWorkflowYamlOrThrow(input.source, input.relativePath);

  const cursor: LineCursor = { index: 0 };
  const nameValue = root.name;
  const hasStringName = typeof nameValue === 'string';
  const workflowName = hasStringName
    ? nameValue
    : basenameOf(input.relativePath);
  const workflowLine = hasStringName
    ? advanceToKeyLine(input.source, cursor, 'name', 'root')
    : 1;

  const workflowQualifiedName = symbolQualifiedName(
    input.relativePath,
    [],
    'workflow',
  );
  const workflowSymbol: CodeGraphSymbolRecord = {
    id: symbolRowId(input.repoId, workflowQualifiedName),
    repositoryId: input.repoId,
    fileId,
    kind: 'workflow',
    name: workflowName,
    qualifiedName: workflowQualifiedName,
    parentSymbolId: null,
    lineStart: workflowLine,
    lineEnd: fileSymbol.lineEnd,
    byteStart: 0,
    byteEnd: input.sizeBytes,
    signature: null,
    exported: false,
    isTest: false,
    extra: {},
  };

  const symbols: CodeGraphSymbolRecord[] = [fileSymbol, workflowSymbol];
  const edges: CodeGraphEdgeRecord[] = [
    containsEdge(input.repoId, fileId, fileSymbol.id, workflowSymbol),
  ];

  const jobs = collectJobs(root.jobs);
  const truncatedJobs = Math.max(0, jobs.length - MAX_JOBS_PER_FILE);
  const retainedJobs = jobs.slice(0, MAX_JOBS_PER_FILE);

  advanceToKeyLine(input.source, cursor, 'jobs', 'root');

  let usesEdgeCount = 0;
  let truncatedUsesEdges = 0;

  for (const job of retainedJobs) {
    const jobLine = advanceToKeyLine(input.source, cursor, job.id, 'any');
    const jobQualifiedName = symbolQualifiedName(
      input.relativePath,
      ['jobs'],
      job.id,
    );
    const jobSymbol: CodeGraphSymbolRecord = {
      id: symbolRowId(input.repoId, jobQualifiedName),
      repositoryId: input.repoId,
      fileId,
      kind: 'workflow_job',
      name: job.id,
      qualifiedName: jobQualifiedName,
      parentSymbolId: workflowSymbol.id,
      lineStart: jobLine,
      lineEnd: jobLine,
      byteStart: 0,
      byteEnd: 0,
      signature: null,
      exported: false,
      isTest: false,
      extra: {},
    };
    symbols.push(jobSymbol);
    edges.push(
      containsEdge(input.repoId, fileId, workflowSymbol.id, jobSymbol),
    );

    for (const usage of job.steps) {
      if (usesEdgeCount >= MAX_USES_EDGES_PER_FILE) {
        truncatedUsesEdges += 1;
        continue;
      }
      const usesLine = advanceToKeyLine(input.source, cursor, 'uses', 'any');
      edges.push({
        id: edgeRowId({
          repoId: input.repoId,
          kind: 'USES_PIPELINE_ACTION',
          sourceId: jobSymbol.id,
          target: `${usage.uses}#${usage.stepIndex}`,
          line: usesLine,
        }),
        repositoryId: input.repoId,
        kind: 'USES_PIPELINE_ACTION',
        sourceSymbolId: jobSymbol.id,
        targetSymbolId: null,
        sourceFileId: fileId,
        targetRef: usage.uses,
        line: usesLine,
        confidenceTier: 'EXTRACTED',
        confidenceScore: 1.0,
        resolverId: null,
        evidence: { stepIndex: usage.stepIndex },
      });
      usesEdgeCount += 1;
    }
  }

  const truncatedFacts = truncatedJobs + truncatedUsesEdges;
  if (truncatedFacts > 0) {
    fileSymbol.extra = { ...fileSymbol.extra, truncatedFacts };
  }

  return {
    file: buildFileRecord(input, 'github-workflow'),
    symbols,
    edges,
  };
}

const ACTION_MANIFEST_LANGUAGE = 'github-action-manifest';

export function extractActionManifestFacts(
  input: NonCodeExtractorInput,
): CodeGraphFileFacts {
  return {
    file: buildFileRecord(input, ACTION_MANIFEST_LANGUAGE),
    symbols: [buildFileSymbol(input)],
    edges: [],
  };
}
