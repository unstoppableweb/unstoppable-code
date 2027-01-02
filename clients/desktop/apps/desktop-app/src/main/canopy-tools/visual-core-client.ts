import {
  WORKER_VISUAL_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerVisualPageParams,
  type WorkerVisualPageResult,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { activeAgentCoreOperations } from './active-agent-core-operations';

const AGENT_VISUALS_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-agent-visuals',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp',
  grants: [WORKER_VISUAL_GRANTS.render],
};

type PageOf<Mode extends WorkerVisualPageParams['mode']> = Omit<
  Extract<WorkerVisualPageParams, { mode: Mode }>,
  'scope' | 'mode'
>;
type MeasureResult = Extract<WorkerVisualPageResult, { mode: 'measure' }>;
type PreviewResult = Extract<WorkerVisualPageResult, { mode: 'preview' }>;

export async function renderVisualThroughCore(
  page: WorkerVisualPageParams,
  signal: AbortSignal | undefined,
): Promise<WorkerVisualPageResult> {
  const result = await activeAgentCoreOperations('visuals').query(
    'worker.visual.render',
    page,
    { caller: AGENT_VISUALS_CALLER, ...(signal ? { signal } : {}) },
  );
  if (result.mode !== 'measure' && result.mode !== 'preview')
    throw new Error('The render result does not match the request.');
  return result;
}

export async function measureVisualThroughCore(
  request: PageOf<'measure'>,
  signal?: AbortSignal,
): Promise<MeasureResult> {
  const result = await renderVisualThroughCore(
    { scope: {}, mode: 'measure', ...request },
    signal,
  );
  if (result.mode !== 'measure')
    throw new Error('The render result does not match the request.');
  return result;
}

export async function previewVisualThroughCore(
  request: PageOf<'preview'>,
  signal?: AbortSignal,
): Promise<PreviewResult> {
  const result = await renderVisualThroughCore(
    { scope: {}, mode: 'preview', ...request },
    signal,
  );
  if (result.mode !== 'preview')
    throw new Error('The render result does not match the request.');
  return result;
}
