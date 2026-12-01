/** Run a billing observability write; logging must never change billing behavior. */
export function logSafely(write: () => void): void {
  try {
    write();
  } catch {
    // swallow: a failed log line must not fail the payment path
  }
}
