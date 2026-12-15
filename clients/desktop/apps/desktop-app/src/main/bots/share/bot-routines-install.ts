/**
 * Add a shared Bot's chat routines to its new copy (CAN-9833), each off and
 * held for review, so nothing the sharer wrote runs until the person turns
 * it on.
 *
 * - Rule H0: each routine is one record, written once with its hold and this
 *   Add's key (`AutomationsService.createUnbound`). There is no second part,
 *   so no routine is ever half made.
 * - Rule K: a create whose key is already on a record returns it and writes
 *   nothing, so a retry, a restart or a lost reply never makes a second one,
 *   and a routine the person edited or turned on since is left as it is.
 * - Rule A: the step finishes only when every routine has its record. The
 *   one definitive refusal, a request this version can't save, is decided
 *   before any write; anything else (Bots off in Labs, a refused or thrown
 *   create) stops the step unfinished, and the Add's next attempt repeats it.
 *   Nothing is ever deleted.
 * - Rule M (CAN-9527): no plugin catalog is read, so a routine is saved with
 *   no plugin selections; the person picks them on the routine.
 */
import type {
  SharedBotChatRoutineAction,
  SharedBotRoutine,
  SharedBotWorkflowRoutineAction,
} from '@canopy/protocol/bots';
import type { BotId } from '@canopy/protocol/chat-targets';
import { localPromptModelFields } from '@canopy/desktop-shared/lib/automation-install';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import type { SharedBotRoutinesConsent } from '@canopy/protocol/bots/share-desktop';
import type { AutomationCreateRequest } from '@canopy/desktop-shared/types';

/**
 * The identity a routine an Add wrote carries. CAN-9819: `turnOn` asks the
 * keyed create to save it on and not held; it is never stored.
 */
export interface SharedBotRoutineKey {
  readonly importKey: string;
  readonly sharedRoutineId: string;
  readonly turnOn?: true;
}

/**
 * What one keyed create did: `saved` (written now, or already there under
 * the key), `labs_off` (Bots was off inside the queued write) or `refused`.
 */
export type SharedBotRoutineCreate = 'saved' | 'labs_off' | 'refused';

export interface SharedBotRoutineInstallDependencies {
  /**
   * Saves one routine off and held under `key`, or finds the one already
   * there. Throws when the outcome is unknown.
   */
  createRoutine: (
    request: AutomationCreateRequest,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  /**
   * CAN-9550 slice 3: adds one workflow routine (`bot-workflow-routine-
   * install.ts`) and returns whether the copy has it from this Add.
   */
  installWorkflowRoutine: (
    routine: SharedBotRoutine & { action: SharedBotWorkflowRoutineAction },
  ) => Promise<boolean>;
}

/** Rule A: the routine step stopped; the Add's next attempt repeats it. */
export class SharedBotRoutinesUnfinishedError extends Error {
  constructor(readonly labsOff: boolean) {
    super('The routines of this Add did not all finish.');
    this.name = 'SharedBotRoutinesUnfinishedError';
  }
}

/**
 * CAN-9819 Rule T: whether the person consented to turning on `routineId`.
 * Only for the share version this Add writes (`contentHash`, computed in
 * main over that document) and only for an id the dialog listed.
 */
export function sharedRoutineConsented(
  consent: SharedBotRoutinesConsent | undefined,
  contentHash: string,
  routineId: string,
): boolean {
  return (
    consent !== undefined &&
    consent.contentHash === contentHash &&
    consent.routineIds.includes(routineId)
  );
}

/** The routine as this computer saves it, for the copy `botId`. */
export function sharedRoutineCreateRequest(
  botId: BotId,
  routine: SharedBotRoutine & { action: SharedBotChatRoutineAction },
): AutomationCreateRequest {
  const { action } = routine;
  return {
    name: routine.name,
    schedule: {
      kind: 'cron',
      expression: routine.schedule.expression,
      timezone: 'local',
    },
    action: {
      type: 'app_advisor_prompt',
      botId,
      prompt: action.prompt,
      ...(action.promptReferences === undefined
        ? {}
        : { promptReferences: action.promptReferences }),
      ...localPromptModelFields(action.modelConfig),
    },
    enabled: false,
  };
}

/**
 * Adds `routines` to `botId` under the Add's `importKey`, in the share's
 * order. Returns how many the copy has from this Add. Throws
 * {@link SharedBotRoutinesUnfinishedError} at the first routine that has no
 * record, and passes on a create's throw (an unknown outcome).
 *
 * CAN-9819: a routine the person consented to (Rule T, checked here, at the
 * write, against the hash of the document being written) is created on and
 * not held. A key already on a record still returns it unchanged (Rule K),
 * so a retry never turns on a routine an earlier attempt wrote held. Rule F:
 * a consented create the service refuses (an enable check) wrote nothing,
 * so it is sent once more held.
 */
export async function installSharedBotRoutines(
  botId: BotId,
  importKey: string,
  routines: readonly SharedBotRoutine[],
  dependencies: SharedBotRoutineInstallDependencies,
  consent?: {
    readonly contentHash: string;
    readonly routines: SharedBotRoutinesConsent | undefined;
  },
): Promise<number> {
  let added = 0;
  for (const routine of routines) {
    if (routine.action.kind === 'workflow') {
      if (
        await dependencies.installWorkflowRoutine({
          ...routine,
          action: routine.action,
        })
      )
        added += 1;
      continue;
    }
    const request = sharedRoutineCreateRequest(botId, {
      ...routine,
      action: routine.action,
    });
    // The one definitive refusal, decided before any write.
    if (validateAutomationCreateRequest(request) !== null) continue;
    const key: SharedBotRoutineKey = {
      importKey,
      sharedRoutineId: routine.id,
    };
    const consented =
      consent !== undefined &&
      sharedRoutineConsented(consent.routines, consent.contentHash, routine.id);
    let outcome = await dependencies.createRoutine(
      request,
      consented ? { ...key, turnOn: true } : key,
    );
    if (consented && outcome === 'refused')
      outcome = await dependencies.createRoutine(request, key);
    if (outcome !== 'saved')
      throw new SharedBotRoutinesUnfinishedError(outcome === 'labs_off');
    added += 1;
  }
  return added;
}
