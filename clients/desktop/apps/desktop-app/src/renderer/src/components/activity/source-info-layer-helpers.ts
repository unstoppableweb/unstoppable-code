const STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  overridden: 'Overridden',
  disabled: 'Disabled',
  absent: 'Not defined',
};

const STATUS_COLORS: Record<string, string> = {
  active: 'fg-success-strong',
  overridden: 'fg-warning',
  disabled: 'fg-destructive-strong',
  absent: 'fg-secondary/60',
};

export function getSourceLayerStatusLabel<S extends string>(status: S): string {
  return STATUS_LABELS[status] ?? status;
}

export function getSourceLayerStatusColor<S extends string>(status: S): string {
  return STATUS_COLORS[status] ?? 'fg-primary/80';
}
