import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { ProviderCliUnavailableError } from '@canopy/core-platform/provider-cli-launcher';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  buildCodexAuthStatus,
  type CoreProviderAuthStatusPort,
} from '@canopy/core-runtime/node/agent/provider-auth';
import { readCodexAdminAccount } from '@canopy/core-runtime/node/catalog/codex-admin-client';
import type { ProviderLaunchPort } from '@canopy/core-runtime/node/catalog/provider-launch';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import { daemonCodexAccountReadOptions } from './marketplace-add-host';
import {
  missingExecutableError,
  readMockAuthInE2e,
} from './provider-auth-claude-status';

declare const __CANOPY_E2E__: boolean | undefined;

interface Options {
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly dataRoot: string;
  readonly launcher: () => ProviderLaunchPort | undefined;
  readonly userEnvironmentInjector: Pick<
    UserEnvironmentInjectorPort,
    'prime' | 'inject'
  >;
}

async function apiKeyRevision(options: Options): Promise<string> {
  const home = resolveCodexHomeFromEnvironment(options);
  if (home && isAbsolute(home)) {
    try {
      const digest = createHash('sha256')
        .update(await readFile(join(home, 'auth.json')))
        .digest('hex');
      return `auth-file:${digest.slice(0, 16)}`;
    } catch {}
  }
  const key = options.environment.OPENAI_API_KEY?.trim();
  return key
    ? `env:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
    : 'unknown';
}

export function createDaemonCodexAuthStatusPort(
  options: Options,
): CoreProviderAuthStatusPort {
  return {
    async probe() {
      if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
        return buildCodexAuthStatus(
          await readMockAuthInE2e('codex/account'),
          () => apiKeyRevision(options),
        );
      }
      const launch = options.launcher();
      if (!launch) throw new Error('Codex account reader unavailable.');
      try {
        const payload = await readCodexAdminAccount({
          ...daemonCodexAccountReadOptions(options, launch),
          timeoutMs: 20_000,
        });
        return await buildCodexAuthStatus(payload, () =>
          apiKeyRevision(options),
        );
      } catch (error) {
        if (error instanceof ProviderCliUnavailableError)
          throw missingExecutableError(error.message);
        throw error;
      }
    },
    async hasUserSuppliedCredential(signal) {
      await options.userEnvironmentInjector.prime(signal);
      const env = options.userEnvironmentInjector.inject({ runtime: 'agent' });
      return Boolean(
        (env.OPENAI_API_KEY ?? options.environment.OPENAI_API_KEY)?.trim(),
      );
    },
  };
}
