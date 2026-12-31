export function formatMemoryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${Math.round(value)} ${units[unitIndex]}`;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

export function formatCpuPercent(percent: number): string {
  if (!Number.isFinite(percent) || percent < 0) return '0';
  return String(Math.min(100, Math.round(percent)));
}

export function describeMemoryReport(report: {
  readonly totalBytes: number;
  readonly createdAt: string;
}): string {
  const size = formatMemoryBytes(report.totalBytes);
  const date = new Date(report.createdAt);
  if (!Number.isFinite(date.getTime())) return size;
  return `${size}, saved ${date.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })}`;
}
