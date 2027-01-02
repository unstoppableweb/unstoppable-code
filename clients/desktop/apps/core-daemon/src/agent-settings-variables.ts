import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  Reflect.get(error, 'code') === 'ENOENT';

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );

export function createDaemonSettingsVariables(options: {
  readonly dataRoot: string;
  readonly secureDataRoot: string;
  readonly injector: () =>
    | Pick<UserEnvironmentInjectorPort, 'prime' | 'resolve'>
    | undefined;
}): (workspaceId: string) => Promise<boolean> {
  return async (workspaceId) => {
    const injector = options.injector();
    if (!injector) throw new Error('The environments are not served.');
    const [current, ...older] = await Promise.all([
      exists(join(options.secureDataRoot, 'environments.json')),
      exists(join(options.dataRoot, 'environments.json')),
      exists(join(options.dataRoot, 'user-environment.json')),
    ]);
    if (!current && older.includes(true))
      throw new Error('The environments are saved in an old format.');
    await injector.prime();
    const { applied } = injector.resolve({ runtime: 'agent', workspaceId });
    return Object.keys(applied).length > 0;
  };
}
