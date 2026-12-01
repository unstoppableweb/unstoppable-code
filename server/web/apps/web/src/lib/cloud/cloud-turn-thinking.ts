import { clampThinkingLevelToDeclared } from '@canopy/protocol/thinking';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';
import { isCoreThinkingLevel, type CoreThinkingUpdate } from './thinking';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('cloud/turn-thinking');

/**
 * The thinking level a turn sends for a model that declares
 * `declaredLevels` (CAN-6632). Core accepts a turn whatever its level, but
 * refuses a level the model doesn't declare only when the runner claims the
 * turn, which then sits QUEUED until it is reaped. Desktop clamps before it
 * sends; this applies the same wire clamp to every web send, including
 * agent, delegated and API sends that bypass a composer.
 *
 * Omission (preserve) and `null` (reset) are not levels, so they pass through,
 * as does any level for a model whose declared levels aren't known. A model
 * that declares no level Core accepts gets `null`: Core runs a turn with no
 * level on any model.
 */
export function thinkingEffortForDeclaredLevels(
  requested: CoreThinkingUpdate | undefined,
  declaredLevels: readonly string[] | undefined,
): CoreThinkingUpdate | undefined {
  if (requested === undefined || requested === null) return requested;
  if (declaredLevels === undefined) return requested;
  const declared = declaredLevels.filter(isCoreThinkingLevel);
  if (declared.length === 0) return null;
  const clamped = clampThinkingLevelToDeclared(requested, declared);
  // Always a declared level for a non-empty set; the guard only narrows.
  return isCoreThinkingLevel(clamped) ? clamped : null;
}

function definitionById(
  definitions: readonly CoreModelDefinition[],
  modelDefinitionId: string,
): CoreModelDefinition | undefined {
  return definitions.find((definition) => definition.id === modelDefinitionId);
}

/**
 * The thinking level to send with a turn on `modelDefinitionId`, the turn's
 * final Core model (CAN-6632). The model's declared levels come from Core's
 * definitions: the shared (cached) global list, else the account's own, which
 * holds AI gateway models. With no model named, or no definition readable,
 * the level is sent as given and Core decides, as before.
 */
export async function thinkingEffortForTurnModel(input: {
  readonly accountId: string;
  readonly chatId: string;
  readonly modelDefinitionId: string | undefined;
  readonly thinkingEffort: CoreThinkingUpdate | undefined;
}): Promise<CoreThinkingUpdate | undefined> {
  const { modelDefinitionId, thinkingEffort } = input;
  if (
    thinkingEffort === undefined ||
    thinkingEffort === null ||
    modelDefinitionId === undefined
  )
    return thinkingEffort;
  let definition: CoreModelDefinition | undefined;
  try {
    const facade = getCoreFacade();
    definition =
      definitionById(await facade.listModelDefinitions(), modelDefinitionId) ??
      definitionById(
        await facade.listAccountModelDefinitions(input.accountId),
        modelDefinitionId,
      );
  } catch (error) {
    logger.warn('turn model thinking levels not read', {
      chatExternalId: input.chatId,
      modelDefinitionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return thinkingEffort;
  }
  return thinkingEffortForDeclaredLevels(
    thinkingEffort,
    definition?.thinkingEffortLevels,
  );
}
