export function logSafely(write: () => void): void {
  try {
    write();
  } catch {}
}
