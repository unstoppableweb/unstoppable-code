import { decryptSecret, encryptSecret } from '@/lib/crypto/envelope-encryption';
import type { McpConnection } from '../../../generated/client';
import {
  MAX_MCP_EXTRA_HEADERS,
  MAX_MCP_EXTRA_HEADER_VALUE_LENGTH,
  MCP_EXTRA_HEADER_STORED_ALLOWED_STRIPPED,
  mcpExtraHeadersProblem,
  parseMcpExtraHeaders,
} from '@canopy/protocol/mcp-servers';
import { mcpConnectionAadFor, type McpConnectionAadScope } from './vault';

export type ExtraHeaders = Record<string, string>;
type ExtraHeadersScope = McpConnectionAadScope;
type StoredExtraHeaders = Pick<
  McpConnection,
  'extraHeadersEnc' | 'extraHeadersKeyVersion'
>;

export const MAX_EXTRA_HEADERS = MAX_MCP_EXTRA_HEADERS;
export const MAX_EXTRA_HEADER_VALUE_LENGTH = MAX_MCP_EXTRA_HEADER_VALUE_LENGTH;
export const STORED_ALLOWED_STRIPPED_HEADERS =
  MCP_EXTRA_HEADER_STORED_ALLOWED_STRIPPED;

/** Validated copy of caller-supplied extra upstream headers, or null. */
export function parseExtraHeaders(value: unknown): ExtraHeaders | null {
  return parseMcpExtraHeaders(value);
}

/** The first header name the rules refuse, when the problem has one. */
export function refusedExtraHeaderName(value: unknown): string | undefined {
  const problem = mcpExtraHeadersProblem(value);
  return problem && 'header' in problem ? problem.header : undefined;
}

/** The start route's refusal body; names the refused header when known. */
export function invalidHeadersBody(header: string | undefined): {
  error: 'invalid_request';
  code: 'invalid_headers';
  header?: string;
} {
  return {
    error: 'invalid_request',
    code: 'invalid_headers',
    ...(header === undefined ? {} : { header }),
  };
}

export function encryptExtraHeaders(
  scope: ExtraHeadersScope,
  headers: ExtraHeaders | undefined,
): StoredExtraHeaders {
  if (!headers || Object.keys(headers).length === 0)
    return { extraHeadersEnc: null, extraHeadersKeyVersion: null };
  const encrypted = encryptSecret(
    JSON.stringify(headers),
    mcpConnectionAadFor(scope),
  );
  return {
    extraHeadersEnc: encrypted.envelope,
    extraHeadersKeyVersion: encrypted.keyVersion,
  };
}

/**
 * Decrypts and re-validates a connection's stored extra headers. Any failure
 * throws a bare `invalid_extra_headers` error: parse errors can quote the
 * plaintext, so no cause is attached.
 */
export function resolveExtraHeaders(
  connection: ExtraHeadersScope & StoredExtraHeaders,
): ExtraHeaders {
  if (!connection.extraHeadersEnc) return {};
  let headers: ExtraHeaders | null = null;
  try {
    if (connection.extraHeadersKeyVersion)
      headers = parseExtraHeaders(
        JSON.parse(
          decryptSecret(
            connection.extraHeadersEnc,
            connection.extraHeadersKeyVersion,
            mcpConnectionAadFor(connection),
          ),
        ),
      );
  } catch {
    headers = null;
  }
  if (!headers) throw new Error('invalid_extra_headers');
  return headers;
}
