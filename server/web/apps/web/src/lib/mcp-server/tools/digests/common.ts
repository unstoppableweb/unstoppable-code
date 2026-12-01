import { z } from 'zod';
import {
  isDigestsEnabled,
  type DigestFlagSurface,
} from '@/lib/feature-flags/digests';
import { DigestReadError } from '@/lib/digests/digest-read-service';
import { DigestPreferencesError } from '@/lib/digests/preferences-service';
import { resolveOrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The canonical lowercase external UUID shape used by the digest APIs. */
export const canonicalUuidSchema = z.string().regex(CANONICAL_UUID_PATTERN);

/** Digest surfaces fail closed when the feature-flag provider is unavailable. */
export async function isDigestSurfaceEnabled(
  surface: DigestFlagSurface,
): Promise<boolean> {
  try {
    return await isDigestsEnabled(surface);
  } catch {
    return false;
  }
}

export function digestSurfaceUnavailable(): ToolError {
  return toolError('not_found', 'This digest surface is not available.');
}

/** Resolve an explicit organization using the live MCP policy and role gates. */
export async function resolveDigestOrganization(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  access: 'read' | 'write',
  minRole: 'MEMBER' | 'ADMIN',
): Promise<Awaited<ReturnType<typeof resolveOrganizationTarget>>> {
  try {
    return await resolveOrganizationTarget(context, organizationId, {
      access,
      minRole,
    });
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization could not be validated.',
      ),
    };
  }
}

/** Trim and sanitize names before using them in confirmation UI. */
export { safeDisplayName as safeDigestDisplayName } from '../../display-name';

export function mapDigestReadError(error: unknown): ToolError {
  if (error instanceof DigestReadError) {
    return error.status === 404
      ? toolError('not_found', 'This digest was not found.')
      : toolError('failed_precondition', 'This digest cannot be read.');
  }
  return toolError('internal_error', 'The digest could not be loaded.');
}

export function mapDigestPreferencesError(error: unknown): ToolError {
  if (error instanceof DigestPreferencesError) {
    if (error.status === 404) {
      return toolError('not_found', 'Digest preferences were not found.');
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required to manage digest preferences.',
      );
    }
  }
  return toolError(
    'internal_error',
    'Digest preferences could not be loaded or saved.',
  );
}
