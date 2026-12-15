import type { CodexSpawnProfileRequest } from '@canopy/execution-engine/node/codex-runtime';
import type { ThreadStartParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/ThreadStartParams';
import { prepareCodexReportOnlyThreadParams } from '@canopy/execution-engine/node/codex-runtime/report-only-thread';
import { getCodexRuntimeService } from '../codex/runtime-service';

/** Electron main's report-only Codex thread, on its own Codex runtime. */
export function prepareCodexReportOnlyThread(
  cwd: string,
  config: NonNullable<ThreadStartParams['config']>,
  profile: CodexSpawnProfileRequest,
): Promise<
  Pick<
    ThreadStartParams,
    'permissions' | 'dynamicTools' | 'environments' | 'config'
  >
> {
  return prepareCodexReportOnlyThreadParams(
    getCodexRuntimeService().admin(),
    cwd,
    config,
    profile,
  );
}
