import { CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CORE_COMPOSITION_REFUSAL_OPERATIONS,
  createCoreCompositionRefusalHandlers,
} from './source-composition-commands';

/*
 * `core.workspace.composition.{combine,retry,split}` on the daemon (CAN-9912).
 * No desktop host runs them: combine's worktree form and retry are the
 * cloud's Add repository (CAN-5710), and the option and preview ids they
 * would redeem come from queries no desktop host serves (CAN-3823). Main's
 * dispatcher answered them in process with the typed refusals their pages
 * document; the daemon answers them with the same handlers, so the caller
 * rule (Q8), codes and messages are unchanged. They read and write nothing,
 * so they take no lease, fence or key reservation.
 */

/** The operations this module serves. */
export const CORE_COMPOSITION_REFUSAL_DAEMON_OPERATIONS: readonly string[] =
  CORE_COMPOSITION_REFUSAL_OPERATIONS;

const COMBINE = 'core.workspace.composition.combine';
const RETRY = 'core.workspace.composition.retry';
const SPLIT = 'core.workspace.composition.split';

/** Combine, retry and split, refused as on the desktop host. */
export function createCoreCompositionRefusalModule(): RuntimeModule {
  const handlers = createCoreCompositionRefusalHandlers();
  return defineRuntimeModule({
    name: 'core.workspace.composition',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        [COMBINE]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[COMBINE],
        [RETRY]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[RETRY],
        [SPLIT]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[SPLIT],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [COMBINE]: handlers[COMBINE],
        [RETRY]: handlers[RETRY],
        [SPLIT]: handlers[SPLIT],
      },
      streams: {},
    },
  });
}
