import { clampThinkingLevelToDeclared } from '@canopy/protocol/thinking';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';
import { isCoreThinkingLevel, type CoreThinkingUpdate } from './thinking';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('cloud/turn-thinking');

export function thinkingEffortForDeclaredLevels(
  requested: CoreThinkingUpdate | undefined,
  declaredLevels: readonly string[] | undefined,
): CoreThinkingUpdate | undefined {
  if (requested === undefined || requested === null) return requested;
  if (declaredLevels === undefined) return requested;
  const declared = declaredLevels.filter(isCoreThinkingLevel);
  if (declared.length === 0) return null;
  const clamped = clampThinkingLevelToDeclared(requested, declared);
  return isCoreThinkingLevel(clamped) ? clamped : null;
}

function definitionById(
  definitions: readonly CoreModelDefinition[],
  modelDefinitionId: string,
): CoreModelDefinition | undefined {
  return definitions.find((definition) => definition.id === modelDefinitionId);
}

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
