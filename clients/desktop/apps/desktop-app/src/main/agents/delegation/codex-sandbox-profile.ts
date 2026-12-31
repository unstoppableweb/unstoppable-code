import {
  buildCodexDelegationPermissionProfiles as buildSharedPermissionProfiles,
  type CodexDelegationSandboxOptions,
} from '@canopy/desktop-shared/node/delegation/codex-sandbox-profile';
import { getAgentSecretAmbientEnvDir } from '../../lib/paths';

export {
  CODEX_DELEGATION_READ_ONLY_PROFILE,
  CODEX_DELEGATION_WRITE_PROFILE,
  type CodexDelegationSandboxProfileName,
} from '@canopy/desktop-shared/node/delegation/codex-sandbox-profile';

export function buildCodexDelegationPermissionProfiles(
  options: Omit<CodexDelegationSandboxOptions, 'ambientSecretDirectory'>,
): ReturnType<typeof buildSharedPermissionProfiles> {
  return buildSharedPermissionProfiles({
    ...options,
    ambientSecretDirectory: getAgentSecretAmbientEnvDir(),
  });
}
