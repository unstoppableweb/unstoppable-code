export function errorLogFields(error: unknown): {
  errorName?: string;
  errorCode?: string;
} {
  const code: unknown =
    error !== null && typeof error === 'object'
      ? Reflect.get(error, 'code')
      : undefined;
  return {
    ...(error instanceof Error ? { errorName: error.name } : {}),
    ...(typeof code === 'string' ? { errorCode: code } : {}),
  };
}
