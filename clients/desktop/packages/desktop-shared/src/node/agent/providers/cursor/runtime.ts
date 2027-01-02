import type { CursorRuntimePort } from '@canopy/core-runtime/node/agent/providers/cursor';
import { cursorMcpCapabilities } from './mcp-executable';

export function createCursorProviderRuntime(): CursorRuntimePort {
  return { cursorMcpCapabilities };
}
