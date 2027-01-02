import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';

export interface CodexCommandSecrets {
  readonly env: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  close(): void;
}

export interface CodexTurnSecrets {
  readonly commands?: (turn: {
    readonly turnRunId: string;
    readonly messageId: string;
    readonly signal: AbortSignal;
  }) => Promise<CodexCommandSecrets | null>;
  readonly hide: (value: unknown) => { readonly value: unknown } | undefined;
  readonly events: (
    payload: Readonly<Record<string, unknown>>,
  ) => readonly Readonly<Record<string, unknown>>[];
}

export type OpenCodexTurnSecrets = (turn: {
  readonly scope: WorkerAgentTurnScope;
  readonly cwd: string;
}) => CodexTurnSecrets;

export const NO_CODEX_TURN_SECRETS: CodexTurnSecrets = {
  hide: (value) => ({ value }),
  events: (payload) => [payload],
};
