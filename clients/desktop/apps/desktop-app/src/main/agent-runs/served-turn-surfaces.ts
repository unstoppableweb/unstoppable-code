import type { WorkerAgentTurnLaunch } from '@canopy/protocol/canopy-core';

/**
 * Surfaces whose turns the worker serves from their launch, read once at
 * begin (CAN-6995 S1b-2c, R5). Debt: removed when every surface is served
 * (S1b-2d); a served run never falls back to a staged one.
 */
export const SERVED_TURN_SURFACES: Readonly<
  Record<WorkerAgentTurnLaunch['surface'], boolean>
> = {
  worktree: false,
  cowork: false,
  standalone: false,
  app_advisor: false,
  pipeline_editor: true,
  hook: false,
};
