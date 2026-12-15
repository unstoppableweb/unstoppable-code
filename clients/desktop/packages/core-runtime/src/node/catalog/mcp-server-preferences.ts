import * as fs from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { McpHttpAuthHandler } from '@canopy/protocol/mcp-servers';
import {
  DEFAULT_MCP_HTTP_AUTH_HANDLER,
  readPreferencesEnvelopeRecord,
} from '@canopy/protocol/preferences';

/**
 * Read-only lookup of the user's default HTTP MCP auth handler from
 * `<dataRoot>/preferences.json`. Kept in its own read-only module so the MCP
 * config repository never touches the preferences namespace in a writing file.
 */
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
  } catch {
    // Absent or unreadable preferences fall back to the default handler.
  }
  return DEFAULT_MCP_HTTP_AUTH_HANDLER;
}
