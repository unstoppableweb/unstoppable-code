import { randomUUID } from 'node:crypto';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { readCodexSavedAccount } from '@canopy/core-platform/codex-saved-account';
import { isCodexSignInVariable } from '@canopy/core-runtime/user-environment';
import { resolveCodexMockAppServerOverride } from '../../e2e-mock-env';
import {
  sanitizeCodexSpawnEnvironment,
  type CodexSpawnProfileRequest,
} from '../../codex-runtime/profile';
import { codexProfileDigest } from '../../codex-runtime/profile-digest-key';

export async function readCodexSignIn(
  environment: Readonly<Record<string, string>> = {},
): Promise<string | null> {
  const overrides = Object.keys(environment)
    .filter(isCodexSignInVariable)
    .sort()
    .map((name) => [name, environment[name]]);
  const saved = await readCodexSavedAccount(resolveCodexHomeFromEnvironment());
  if (overrides.length > 0)
    return codexProfileDigest(JSON.stringify([saved, overrides]));
  return typeof saved === 'string' ? codexProfileDigest(saved) : null;
}

export const unknownCodexSignIn = (): string =>
  codexProfileDigest(randomUUID());

export const ownCodexSignIn = async (
  environment?: Readonly<Record<string, string>>,
): Promise<string> =>
  (await readCodexSignIn(environment)) ?? unknownCodexSignIn();

export function codexTurnProfile(
  environment: Readonly<Record<string, string>>,
  modelCatalog?: string,
  signIn?: string,
): CodexSpawnProfileRequest {
  const mock = resolveCodexMockAppServerOverride();
  return {
    environmentPolicy: 'agent',
    environment: {
      ...sanitizeCodexSpawnEnvironment({ ...environment }),
      ...mock?.env,
    },
    configArgs: [
      ...(mock?.configArgs ?? []),
      ...(modelCatalog === undefined
        ? []
        : ['-c', `model_catalog_json=${JSON.stringify(modelCatalog)}`]),
    ],
    ...(mock
      ? { mockProviderId: 'canopy-e2e' }
      : signIn !== undefined && { signedInAccount: signIn }),
    includeCanopySecrets: false,
    threadOnlyProviderBaseUrl: true,
  };
}

export async function codexSignInProfile(
  environment: Readonly<Record<string, string>>,
): Promise<CodexSpawnProfileRequest> {
  return codexTurnProfile(
    environment,
    undefined,
    await ownCodexSignIn(environment),
  );
}
