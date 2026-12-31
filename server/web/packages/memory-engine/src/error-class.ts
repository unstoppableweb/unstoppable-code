const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface ErrorClass {
  errorName: string;
  code?: string;
}

export function errorClass(error: unknown): ErrorClass {
  const name = error instanceof Error ? error.name : '';
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
  return {
    errorName: IDENTIFIER.test(name) ? name : 'unknown',
    ...(typeof code === 'string' && IDENTIFIER.test(code) ? { code } : {}),
  };
}
