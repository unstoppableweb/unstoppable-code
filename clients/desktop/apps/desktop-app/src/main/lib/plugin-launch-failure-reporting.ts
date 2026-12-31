import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { classifySystemError } from '@canopy/desktop-shared/node/lib/app-error-classification';

type PluginLaunchFailureSource =
  | 'plugin.claude_projection'
  | 'plugin.mcp_server_read';

export function reportPluginLaunchFailure(
  error: unknown,
  source: PluginLaunchFailureSource,
): void {
  try {
    reportMainAppError(classifySystemError(error), { source });
  } catch {}
}
