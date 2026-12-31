export class McpHarnessInstallUnconfirmedError extends Error {
  constructor(write = true) {
    super(
      write
        ? "The app's background service stopped before it confirmed this change. Reopen this connection and try again."
        : "The app's background service stopped before it finished this request. Try again.",
    );
    this.name = 'McpHarnessInstallUnconfirmedError';
  }
}

const admissions = new Map<string, () => void>();

export async function withMcpHarnessCommitAdmission<T>(
  lease: string,
  assertCurrent: (() => void) | undefined,
  send: () => Promise<T>,
): Promise<T> {
  if (admissions.has(lease)) throw new Error('Duplicate MCP harness commit.');
  if (!assertCurrent) return send();
  admissions.set(lease, assertCurrent);
  try {
    return await send();
  } finally {
    admissions.delete(lease);
  }
}

export function assertMcpHarnessCommitCurrent(lease: string): void {
  admissions.get(lease)?.();
}
