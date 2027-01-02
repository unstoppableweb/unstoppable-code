import type { ServerResponse } from 'node:http';
import {
  writeBrandedCallbackPage,
  type CallbackPageBrand,
} from '../branded-callback-page';

export interface McpOAuthCallbackPageResult {
  readonly success: boolean;
  readonly message: string;
}

export function writeMcpOAuthCallbackPage(
  response: ServerResponse,
  statusCode: number,
  brand: CallbackPageBrand,
  result: McpOAuthCallbackPageResult,
): void {
  writeBrandedCallbackPage(response, statusCode, brand, {
    tone: result.success ? 'success' : 'error',
    title: result.success ? 'Connected' : `Couldn't connect`,
    message: result.success
      ? `${brand.displayName} can now use this server.`
      : `Head back to ${brand.displayName} and try connecting again.`,
    detail: result.message,
    scrubQuery: true,
  });
}
