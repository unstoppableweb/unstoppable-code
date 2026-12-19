import {
  BOTS_EXPERIMENT_ID,
  parseLabsExperimentAvailability,
  resolveLabsExperiment,
  WEB_FOLLOWED_LABS_EXPERIMENTS,
  WEB_LABS_EXPERIMENTS,
  type AccountLabsResponse,
  type LabsExperimentAvailability,
  type LabsExperimentChoiceRequest,
  type SharedLabsExperiment,
} from '@canopy/protocol/experiments';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from '@/lib/feature-flags/context';
import { variation } from '@/lib/feature-flags/server';
import { loggerFor } from '@/lib/logger';
import {
  listExperimentChoices,
  readExperimentChoice,
  setExperimentChoice,
} from './choices-service';

/** A signed-in account, as web's session and API principals carry it. */
export type AccountLabsUser = BrowserFeatureFlagUser & { readonly id: number };

export class AccountLabsExperimentNotListedError extends Error {
  readonly code = 'experiment_not_listed';
  constructor() {
    super('Experiment is not listed for this account.');
  }
}

/**
 * Each web Labs experiment's availability for this account. A context or
 * evaluation failure hides the experiment rather than guessing: web Labs
 * then lists nothing and every experiment stays off.
 */
async function availabilities(
  user: BrowserFeatureFlagUser,
  experiments: readonly SharedLabsExperiment[] = WEB_LABS_EXPERIMENTS,
): Promise<Map<string, LabsExperimentAvailability>> {
  const result = new Map<string, LabsExperimentAvailability>();
  try {
    const context = await buildBrowserUserFeatureFlagContext(user);
    for (const experiment of experiments) {
      result.set(
        experiment.id,
        parseLabsExperimentAvailability(
          await variation(experiment.flagKey, context),
          'hidden',
        ),
      );
    }
  } catch (error) {
    loggerFor('feature-flags').warn('Web Labs availability failed', {
      error,
    });
  }
  return result;
}

function resolve(
  experiments: readonly SharedLabsExperiment[],
  available: ReadonlyMap<string, LabsExperimentAvailability>,
  choices: Readonly<Record<string, boolean>>,
): AccountLabsResponse {
  return {
    experiments: experiments.flatMap((experiment) => {
      const state = resolveLabsExperiment({
        experimentId: experiment.id,
        availability: available.get(experiment.id) ?? 'hidden',
        choice: Object.prototype.hasOwnProperty.call(choices, experiment.id)
          ? (choices[experiment.id] ?? null)
          : null,
        // Web lists only experiments that stand on their own.
        earlyAccessEnabled: false,
        requiresEarlyAccess: false,
      });
      return state.listed
        ? [
            {
              id: experiment.id,
              name: experiment.name,
              description: experiment.description,
              enabled: state.enabled,
            },
          ]
        : [];
    }),
  };
}

/** Whether account Labs lists anything for this user; gates its nav item. */
export async function listsAccountLabs(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  const available = await availabilities(user);
  return resolve(WEB_LABS_EXPERIMENTS, available, {}).experiments.length > 0;
}

/** The experiments account Labs lists for this account, with their state. */
export async function listAccountLabs(
  user: AccountLabsUser,
): Promise<AccountLabsResponse> {
  const [available, { choices }] = await Promise.all([
    availabilities(user),
    listExperimentChoices(user.id),
  ]);
  return resolve(WEB_LABS_EXPERIMENTS, available, choices);
}

/**
 * Saves the account's choice for one listed web experiment and returns the
 * list at that commit. The choice is the same account choice desktop reads,
 * so it follows the account to every device.
 */
export async function setAccountLabsChoice(
  user: AccountLabsUser,
  input: LabsExperimentChoiceRequest,
): Promise<AccountLabsResponse> {
  const available = await availabilities(user);
  const listed = resolve(WEB_LABS_EXPERIMENTS, available, {}).experiments.some(
    (experiment) => experiment.id === input.experimentId,
  );
  if (!listed) throw new AccountLabsExperimentNotListedError();
  const result = await setExperimentChoice(
    user.id,
    input.experimentId,
    input.enabled,
  );
  return resolve(WEB_LABS_EXPERIMENTS, available, result.choices ?? {});
}

/**
 * Whether one web Labs experiment, listed or followed
 * (`WEB_FOLLOWED_LABS_EXPERIMENTS`), is on for this account. Runs on page
 * renders, so it reads the one stored choice without the owner lock. Bots
 * follow the flag alone (CAN-10543): their choice is not read, and they are
 * never listed, so this reads `enabled` without the listed filter.
 */
export async function isAccountLabsExperimentEnabled(
  user: AccountLabsUser,
  experimentId: string,
): Promise<boolean> {
  const experiment = [
    ...WEB_LABS_EXPERIMENTS,
    ...WEB_FOLLOWED_LABS_EXPERIMENTS,
  ].find((entry) => entry.id === experimentId);
  if (experiment === undefined) return false;
  try {
    const [available, choice] = await Promise.all([
      availabilities(user, [experiment]),
      experimentId === BOTS_EXPERIMENT_ID
        ? null
        : readExperimentChoice(user.id, experimentId),
    ]);
    return resolveLabsExperiment({
      experimentId,
      availability: available.get(experimentId) ?? 'hidden',
      choice,
      // Web lists only experiments that stand on their own.
      earlyAccessEnabled: false,
      requiresEarlyAccess: false,
    }).enabled;
  } catch (error) {
    loggerFor('experiments').warn('Web Labs state failed', { error });
    return false;
  }
}
