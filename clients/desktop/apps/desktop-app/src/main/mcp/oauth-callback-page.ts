import type { ServerResponse } from 'node:http';
import {
  writeMcpOAuthCallbackPage as writeCallbackPage,
  type McpOAuthCallbackPageResult,
} from '@canopy/core-runtime/node/mcp-oauth/callback-page';
import { CALLBACK_PAGE_BRAND } from '../lib/branded-callback-page';

export function writeMcpOAuthCallbackPage(
  response: ServerResponse,
  statusCode: number,
  result: McpOAuthCallbackPageResult,
): void {
  writeCallbackPage(response, statusCode, CALLBACK_PAGE_BRAND, result);
}
