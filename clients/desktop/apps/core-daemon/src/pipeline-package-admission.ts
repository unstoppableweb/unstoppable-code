import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  pipelineLaunchRefusedError,
  pipelinePackageRefusedError,
  pipelinePackageUnavailableError,
} from '@canopy/core-runtime/node/pipeline';
import { readCapabilityPackageInstalls } from '@canopy/core-runtime/node/pipeline/package-installs/read';
import type {
  WorkerPipelineExecutionStartParams,
  WorkerPipelineHostLaunch,
  WorkerPipelineLaunchPackage,
} from '@canopy/protocol/canopy-core';
import { pipelinePackageCacheSegments } from '@canopy/protocol/pipelines';
import { admitPipelinePath } from './pipeline-launch-roots';

export type LivePipelinePackageSource = Extract<
  WorkerPipelineLaunchPackage['source'],
  { kind: 'shared' | 'curated' }
>;

export type ConfirmLivePipelinePackage = (
  source: LivePipelinePackageSource,
  expected: { readonly digest: string; readonly pipelineContentHash: string },
  signal: AbortSignal,
) => Promise<boolean>;

export function refuseForeignPipelinePackage(
  operation: string,
  { caller, execution }: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  if (operation !== 'worker.pipeline.execution.start') return;
  const source = execution?.pipelineLaunch?.pipelinePackage?.source;
  if (source === undefined) return;
  const live = source.kind === 'shared' || source.kind === 'curated';
  if (
    caller.interfaceKind !== 'desktop' ||
    (live && !isDesktopPeerCaller(caller))
  )
    throw pipelineLaunchRefusedError();
}

const CONFIRM_TIMEOUT_MS = 20_000;

function member(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

async function isInstalled(
  dataRoot: string,
  source: Exclude<
    WorkerPipelineLaunchPackage['source'],
    LivePipelinePackageSource
  >,
  digest: string,
  pipelineContentHash: string,
): Promise<boolean> {
  return (await readCapabilityPackageInstalls(dataRoot)).some(
    (record) =>
      record.distributionMode !== 'definition_only' &&
      record.packageDigest === digest &&
      record.pipelineContentHash === pipelineContentHash &&
      (source.kind === 'pipeline'
        ? record.owner.kind === 'pipeline' &&
          record.owner.localPipelineId === source.localPipelineId
        : record.owner.kind === 'automation' &&
          record.owner.localAutomationId === source.localAutomationId),
  );
}

async function isApproved(
  dataRoot: string,
  params: WorkerPipelineExecutionStartParams,
  launch: WorkerPipelineHostLaunch,
  sent: WorkerPipelineLaunchPackage,
  confirm: ConfirmLivePipelinePackage | undefined,
): Promise<boolean> {
  const { digest, source } = sent;
  const pipelineContentHash = createHash('sha256')
    .update(sent.rawPipeline)
    .digest('hex');
  if (source.kind === 'pipeline' || source.kind === 'automation') {
    if (
      source.kind === 'pipeline' &&
      source.localPipelineId !== params.pipelineId
    )
      return false;
    return isInstalled(dataRoot, source, digest, pipelineContentHash).catch(
      () => false,
    );
  }
  const named =
    source.kind === 'shared'
      ? member(launch.sharedPipelineSource, 'remoteId') === source.remoteId
      : member(launch.curatedPipelineSource, 'key') === source.key;
  if (!named) return false;
  if (!confirm) throw pipelinePackageUnavailableError();
  return confirm(
    source,
    { digest, pipelineContentHash },
    AbortSignal.timeout(CONFIRM_TIMEOUT_MS),
  ).catch(() => {
    throw pipelinePackageUnavailableError();
  });
}

export async function admitPipelinePackage(options: {
  readonly dataRoot: string;
  readonly params: WorkerPipelineExecutionStartParams;
  readonly launch: WorkerPipelineHostLaunch;
  readonly unattended: boolean;
  readonly confirm?: ConfirmLivePipelinePackage;
}): Promise<string | undefined> {
  const { dataRoot, params, launch } = options;
  const sent = launch.pipelinePackage;
  if (sent === undefined) return undefined;
  if (
    options.unattended ||
    (sent.cacheLane !== undefined && sent.source.kind !== 'shared')
  )
    throw pipelineLaunchRefusedError();
  if (!(await isApproved(dataRoot, params, launch, sent, options.confirm)))
    throw pipelinePackageRefusedError('unapproved');
  const folder = join(
    dataRoot,
    'pipeline-packages',
    'v1',
    ...(sent.cacheLane === undefined ? [] : ['lanes', sent.cacheLane]),
    ...pipelinePackageCacheSegments(sent.digest),
  );
  try {
    if (
      (await admitPipelinePath(folder, [dataRoot])) === folder &&
      (await stat(folder)).isDirectory()
    )
      return folder;
  } catch {}
  throw pipelinePackageRefusedError('changed');
}
