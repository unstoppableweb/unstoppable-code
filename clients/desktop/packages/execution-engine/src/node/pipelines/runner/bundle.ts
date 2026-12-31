import { createHash } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { WORKER_PIPELINE_HOST_ACTIONS } from '@canopy/protocol/canopy-core';
import { PIPELINE_RUNNER_BUNDLE_LAYOUT } from './runner';

const SHA256 = /^[a-f0-9]{64}$/;

const ToolSchema = z.strictObject({
  version: z.string().min(1).max(64),
  sha256: z.string().regex(SHA256),
});

export const PipelineRunnerBundleRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  brand: z.string().min(1).max(64),
  flavor: z.string().min(1).max(32),
  version: z.string().min(1).max(64),
  target: z.enum(['linux-x64', 'linux-arm64']),
  sourceSha: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .nullable(),
  daemon: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  tools: z.strictObject({
    node: ToolSchema,
    claude: ToolSchema,
    codex: ToolSchema,
    gh: ToolSchema,
    rtk: ToolSchema,
  }),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(1024),
        sha256: z.string().regex(SHA256),
        size: z.number().int().min(0),
        executable: z.boolean(),
      }),
    )
    .min(1),
});

export type PipelineRunnerBundleRecord = z.infer<
  typeof PipelineRunnerBundleRecordSchema
>;

export interface PipelineRunnerBundle {
  readonly record: PipelineRunnerBundleRecord;
  readonly digest: string;
}

export async function readPipelineRunnerBundle(
  bundleRoot: string,
): Promise<PipelineRunnerBundle> {
  const bytes = await readFile(
    path.join(bundleRoot, PIPELINE_RUNNER_BUNDLE_LAYOUT.record),
  );
  const record = PipelineRunnerBundleRecordSchema.parse(
    JSON.parse(bytes.toString('utf8')),
  );
  return {
    record,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

export function pipelineRunnerStartedReport(bundle: PipelineRunnerBundle): {
  readonly event: 'pipeline-runner.started';
  readonly version: string;
  readonly digest: string;
  readonly brand: string;
  readonly flavor: string;
  readonly target: string;
  readonly sourceSha: string | null;
  readonly tools: Readonly<Record<string, string>>;
} {
  const { record } = bundle;
  return {
    event: 'pipeline-runner.started',
    version: record.version,
    digest: bundle.digest,
    brand: record.brand,
    flavor: record.flavor,
    target: record.target,
    sourceSha: record.sourceSha,
    tools: Object.fromEntries(
      Object.entries(record.tools).map(([name, tool]) => [name, tool.version]),
    ),
  };
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk: Buffer | string) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function bundleFiles(root: string, relative = ''): Promise<string[]> {
  const entries = await readdir(path.join(root, relative), {
    withFileTypes: true,
  });
  const files: string[] = [];
  for (const entry of entries) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await bundleFiles(root, name)));
    else files.push(name);
  }
  return files;
}

export async function verifyPipelineRunnerBundle(
  bundleRoot: string,
  record: PipelineRunnerBundleRecord,
): Promise<readonly string[]> {
  const problems: string[] = [];
  const recorded = new Set(record.files.map((file) => file.path));
  for (const file of record.files) {
    const absolute = path.join(bundleRoot, ...file.path.split('/'));
    let stats: Stats;
    try {
      stats = await lstat(absolute);
    } catch {
      problems.push(`missing: ${file.path}`);
      continue;
    }
    if (!stats.isFile()) {
      problems.push(`not a regular file: ${file.path}`);
      continue;
    }
    if (((stats.mode & 0o111) !== 0) !== file.executable)
      problems.push(`wrong mode: ${file.path}`);
    if (
      stats.size !== file.size ||
      (await sha256File(absolute)) !== file.sha256
    )
      problems.push(`changed: ${file.path}`);
  }
  for (const file of await bundleFiles(bundleRoot))
    if (file !== PIPELINE_RUNNER_BUNDLE_LAYOUT.record && !recorded.has(file))
      problems.push(`not in the record: ${file}`);
  const actions = PIPELINE_RUNNER_BUNDLE_LAYOUT.bundledActions
    .split(path.sep)
    .join('/');
  for (const action of WORKER_PIPELINE_HOST_ACTIONS)
    if (!recorded.has(`${actions}/${action}/action.yml`))
      problems.push(`missing host-step manifest: ${action}`);
  return problems;
}
