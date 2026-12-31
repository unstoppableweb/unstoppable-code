import { extractPrismaFacts } from './prisma-extractor';
import type { CodeGraphFileFacts } from '../types/code-graph';
import type { CodeGraphParserRuntime } from '../parser/runtime';
import { extractMarkdownFacts } from './markdown-extractor';
import {
  extractMcpConfigFacts,
  extractPackageJsonFacts,
  extractTsconfigFacts,
} from './manifest-extractors';
import {
  extractActionManifestFacts,
  extractWorkflowFacts,
} from './workflow-extractor';

export interface NonCodeExtractorInput {
  repoId: string;
  relativePath: string;
  absolutePath: string;
  source: string;
  sizeBytes: number;
  mtimeNs: string;
  contentHash: string;
  runtime: CodeGraphParserRuntime;
}

export type NonCodeExtractor = (
  input: NonCodeExtractorInput,
) => Promise<CodeGraphFileFacts> | CodeGraphFileFacts;

export interface NonCodeExtractorDefinition {
  id: string;
  matches(relativePath: string): boolean;
  extract: NonCodeExtractor;
}

function basenameOf(relativePath: string): string {
  return relativePath.split('/').pop() ?? relativePath;
}

const TSCONFIG_BASENAME_PATTERN = /^tsconfig(\..+)?\.json$/;

const GITHUB_WORKFLOW_PATH_PATTERN = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/;

const ACTION_MANIFEST_BASENAME_PATTERN = /^action\.ya?ml$/;

const extractMarkdown: NonCodeExtractor = (input) =>
  extractMarkdownFacts(input);

const extractPackageJson: NonCodeExtractor = (input) =>
  extractPackageJsonFacts(input);

const extractTsconfig: NonCodeExtractor = (input) =>
  extractTsconfigFacts(input);

const extractMcpConfig: NonCodeExtractor = (input) =>
  extractMcpConfigFacts(input);

const extractGithubWorkflow: NonCodeExtractor = (input) =>
  extractWorkflowFacts(input);

const extractGithubActionManifest: NonCodeExtractor = (input) =>
  extractActionManifestFacts(input);

export const CODE_GRAPH_NON_CODE_EXTRACTORS: readonly NonCodeExtractorDefinition[] =
  [
    {
      id: 'markdown',
      matches: (relativePath: string): boolean => {
        const lower = relativePath.toLowerCase();
        return lower.endsWith('.md') || lower.endsWith('.mdx');
      },
      extract: extractMarkdown,
    },
    {
      id: 'prisma',
      matches: (relativePath: string): boolean =>
        relativePath.toLowerCase().endsWith('.prisma'),
      extract: extractPrismaFacts,
    },
    {
      id: 'package-json',
      matches: (relativePath: string): boolean =>
        basenameOf(relativePath) === 'package.json',
      extract: extractPackageJson,
    },
    {
      id: 'tsconfig',
      matches: (relativePath: string): boolean =>
        TSCONFIG_BASENAME_PATTERN.test(basenameOf(relativePath)),
      extract: extractTsconfig,
    },
    {
      id: 'mcp-config',
      matches: (relativePath: string): boolean => {
        const basename = basenameOf(relativePath);
        return basename === '.mcp.json' || basename === 'mcp.json';
      },
      extract: extractMcpConfig,
    },
    {
      id: 'github-workflow',
      matches: (relativePath: string): boolean =>
        GITHUB_WORKFLOW_PATH_PATTERN.test(relativePath.toLowerCase()),
      extract: extractGithubWorkflow,
    },
    {
      id: 'github-action-manifest',
      matches: (relativePath: string): boolean =>
        ACTION_MANIFEST_BASENAME_PATTERN.test(
          basenameOf(relativePath).toLowerCase(),
        ),
      extract: extractGithubActionManifest,
    },
  ];

export function nonCodeExtractorForPath(
  relativePath: string,
): NonCodeExtractorDefinition | undefined {
  return CODE_GRAPH_NON_CODE_EXTRACTORS.find((extractor) =>
    extractor.matches(relativePath),
  );
}
