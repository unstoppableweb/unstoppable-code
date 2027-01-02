const WHOLE_TURN_AGENTS = ['codex', 'antigravity'] as const;

export type WholeTurnAgent = (typeof WHOLE_TURN_AGENTS)[number];

export const isWholeTurnAgent = (
  agent: string | null | undefined,
): agent is WholeTurnAgent =>
  WHOLE_TURN_AGENTS.some((limited) => limited === agent);
