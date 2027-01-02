import * as fs from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { McpHttpAuthHandler } from '@canopy/protocol/mcp-servers';
import {
  DEFAULT_MCP_HTTP_AUTH_HANDLER,
  readPreferencesEnvelopeRecord,
} from '@canopy/protocol/preferences';

export async function readMcpDefaultHttpAuthHandler(
  dataRoot: string,
): Promise<McpHttpAuthHandler> {
  try {
    const raw: unknown = JSON.parse(
      await fs.readFile(join(resolve(dataRoot), 'preferences.json'), 'utf8'),
    );
    const preferences = readPreferencesEnvelopeRecord(raw);
    const handler = preferences?.mcpHttpAuthDefaultHandler;
    if (
      handler === 'canopy' ||
      handler === 'provider' ||
      handler === 'account'
    ) {
      return handler;
    }
  } catch {}
  return DEFAULT_MCP_HTTP_AUTH_HANDLER;
}
