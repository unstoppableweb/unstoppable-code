import { annotateRequestError } from '@/lib/observability/request-context';
import { z } from 'zod';

export class AbuseAdminError extends Error {
  constructor(
    public readonly status: 400 | 409,
    message: string,
    public readonly details?: {
      expectedCount?: number;
      eligibleCount?: number;
      auditId?: string;
    },
  ) {
    super(message);
    this.name = 'AbuseAdminError';
  }
}

export function serializeAbuseError(error: unknown): {
  status: number;
  error: string;
  expectedCount?: number;
  eligibleCount?: number;
  auditId?: string;
} {
  if (error instanceof AbuseAdminError) {
    return {
      status: error.status,
      error: error.message,
      ...(error.details?.expectedCount !== undefined
        ? { expectedCount: error.details.expectedCount }
        : {}),
      ...(error.details?.eligibleCount !== undefined
        ? { eligibleCount: error.details.eligibleCount }
        : {}),
      ...(error.details?.auditId !== undefined
        ? { auditId: error.details.auditId }
        : {}),
    };
  }
  if (error instanceof z.ZodError)
    return { status: 400, error: 'Invalid abuse admin request' };
  annotateRequestError(error);
  return { status: 500, error: 'Internal abuse admin error' };
}
