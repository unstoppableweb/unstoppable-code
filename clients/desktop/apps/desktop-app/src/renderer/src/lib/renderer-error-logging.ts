function serializeUnknownForLogging(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }

  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return Object.prototype.toString.call(value);
    }
  }

  return value;
}

function formatDetailsForLogging(details: Record<string, unknown>): string {
  const serialized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    serialized[key] = serializeUnknownForLogging(value);
  }

  try {
    return JSON.stringify(serialized);
  } catch {
    return Object.prototype.toString.call(details);
  }
}

export function reportRendererConsoleError(
  message: string,
  details?: Record<string, unknown>,
): void {
  if (details) {
    // eslint-disable-next-line no-console
    console.error(`[renderer] ${message} ${formatDetailsForLogging(details)}`);
    return;
  }

  // eslint-disable-next-line no-console
  console.error(`[renderer] ${message}`);
}

export function reportUnhandledRendererRejection(reason: unknown): void {
  reportRendererConsoleError('Unhandled renderer promise rejection', {
    reason: serializeUnknownForLogging(reason),
  });
}

export function installRendererErrorLogging(): () => void {
  const handleError = (event: ErrorEvent): void => {
    reportRendererConsoleError('Unhandled renderer error', {
      message: event.message,
      filename: event.filename,
      line: event.lineno,
      column: event.colno,
      error: serializeUnknownForLogging(event.error),
    });
  };

  const handleUnhandledRejection = (event: PromiseRejectionEvent): void => {
    reportUnhandledRendererRejection(event.reason);
  };

  window.addEventListener('error', handleError);
  window.addEventListener('unhandledrejection', handleUnhandledRejection);

  return (): void => {
    window.removeEventListener('error', handleError);
    window.removeEventListener('unhandledrejection', handleUnhandledRejection);
  };
}
