import type { RemoteControlPipelineListResult } from '@canopy/protocol/remote-control/shell';
import { fitListResult } from './result-budget';

export function fitPipelineListResult(
  pipelines: RemoteControlPipelineListResult['pipelines'],
  options: {
    truncated?: boolean;
  } = {},
): RemoteControlPipelineListResult {
  return fitListResult(
    pipelines,
    (rows, truncated): RemoteControlPipelineListResult => ({
      pipelines: rows,
      ...(truncated ? { truncated: true } : {}),
    }),
    options.truncated,
  );
}
