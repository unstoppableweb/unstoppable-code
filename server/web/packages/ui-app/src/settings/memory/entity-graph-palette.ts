export const ENTITY_KIND_COLOR_VARIABLES = {
  service: '--bg-accent',
  code: '--bg-success',
  tool: '--bg-warning',
} as const;

export type EntityGraphKind = keyof typeof ENTITY_KIND_COLOR_VARIABLES;
