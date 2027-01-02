import type { SettingsOperationName } from '@canopy/protocol/settings';
import { ORGANIZATION_SETTINGS_OPERATIONS } from '@canopy/protocol/settings/operations-organization';
import type { ProjectSetupSettingsCalls } from '../organization-capabilities/web-core-calls';
import type { SettingsOrchestratedOperation } from './account-organization-settings';
import { projectDefaultsSettingsError } from './organization-project-defaults-settings';

const READ = 'organization.projects.setup';
const CANDIDATES = 'organization.projects.setup.recommendedConnectorCandidates';
const UPDATE = 'organization.projects.setup.update';

export function projectSetupUpdateProjectId(
  name: SettingsOperationName,
  validatedInput: unknown,
): string | null {
  if (name !== UPDATE) return null;
  const input =
    ORGANIZATION_SETTINGS_OPERATIONS[UPDATE].input.safeParse(validatedInput);
  return input.success ? input.data.projectId : null;
}

export function projectSetupOrchestration(
  name: SettingsOperationName,
  validatedInput: unknown,
  getCalls: () => Promise<ProjectSetupSettingsCalls>,
): SettingsOrchestratedOperation | null {
  if (name === READ) {
    const input =
      ORGANIZATION_SETTINGS_OPERATIONS[READ].input.safeParse(validatedInput);
    if (!input.success) return null;
    return async (): Promise<unknown> => {
      try {
        return await (await getCalls()).read(input.data.projectId);
      } catch (error) {
        throw projectDefaultsSettingsError(error, false);
      }
    };
  }
  if (name === CANDIDATES) {
    const input =
      ORGANIZATION_SETTINGS_OPERATIONS[CANDIDATES].input.safeParse(
        validatedInput,
      );
    if (!input.success) return null;
    return async (): Promise<unknown> => {
      try {
        return await (await getCalls()).candidates(input.data);
      } catch (error) {
        throw projectDefaultsSettingsError(error, false);
      }
    };
  }
  if (name === UPDATE) {
    const input =
      ORGANIZATION_SETTINGS_OPERATIONS[UPDATE].input.safeParse(validatedInput);
    if (!input.success) return null;
    return async (): Promise<unknown> => {
      try {
        return await (await getCalls()).update(input.data);
      } catch (error) {
        throw projectDefaultsSettingsError(error, true);
      }
    };
  }
  return null;
}
