export const OPERATION_UNSUPPORTED_CODE = 'operation_unsupported';

export function isUnsupportedOperation(
  error: unknown,
): error is { readonly code: typeof OPERATION_UNSUPPORTED_CODE } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === OPERATION_UNSUPPORTED_CODE
  );
}
