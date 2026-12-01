import { DirectControlError } from './client';
import { DIRECT_FAILURE_CODES, type DirectFailureCode } from './protocol';

/** The typed refusal code of a rejected owner call, if it has one. */
export function directFailureCodeOf(error: unknown): DirectFailureCode | null {
  if (!(error instanceof DirectControlError)) return null;
  const code = error.code;
  return DIRECT_FAILURE_CODES.find((candidate) => candidate === code) ?? null;
}
