import {
  connectExecutionHostChannel,
  type ExecutionHostChannel,
} from '@canopy/core-platform/execution-host/channel';
import { materializeCodexPluginCapabilities } from '@canopy/execution-engine/node/plugins/codex-plugin-materialization';
import { getCodexCompatibilityCacheRootDir } from '../lib/paths';
import type {
  CodexPluginMaterializationRequest,
  CodexPluginMaterializationResponse,
} from './codex-plugin-materialization-protocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRequest(value: unknown): value is CodexPluginMaterializationRequest {
  if (!isRecord(value)) return false;
  if (value.type === 'shutdown') return true;
  return value.type === 'materialize' && typeof value.requestId === 'string';
}

export function startCodexPluginMaterializationWorker(
  parentPort: ExecutionHostChannel,
  exitProcess: (code: number) => void = (code) => process.exit(code),
): void {
  parentPort.on('message', (event: unknown): void => {
    const payload =
      isRecord(event) && 'data' in event && !isRequest(event)
        ? event.data
        : event;
    if (!isRequest(payload)) return;
    if (payload.type === 'shutdown') {
      parentPort.postMessage({
        type: 'shutdown-complete',
      } satisfies CodexPluginMaterializationResponse);
      exitProcess(0);
      return;
    }
    try {
      parentPort.postMessage({
        type: 'result',
        requestId: payload.requestId,
        result: materializeCodexPluginCapabilities({
          cacheRoot: getCodexCompatibilityCacheRootDir(),
          nativeProjectionRoot: payload.nativeProjectionRoot,
          plugins: payload.plugins,
          skills: payload.skills,
        }),
      } satisfies CodexPluginMaterializationResponse);
    } catch (error) {
      parentPort.postMessage({
        type: 'error',
        requestId: payload.requestId,
        message: error instanceof Error ? error.message : String(error),
      } satisfies CodexPluginMaterializationResponse);
    }
  });
}

const workerChannel = connectExecutionHostChannel();
if (workerChannel) {
  startCodexPluginMaterializationWorker(workerChannel, (code) =>
    workerChannel.exit(code),
  );
}
