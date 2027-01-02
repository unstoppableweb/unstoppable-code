import { mkdir } from 'node:fs/promises';
import { getDefaultReposDir } from './paths';
import { readPreferencesFile } from './preferences-store';

export async function resolveOrgProjectSetupDestination(): Promise<string> {
  const preferences = await readPreferencesFile();
  if (preferences.orgProjectDefaultDestinationRoot)
    return preferences.orgProjectDefaultDestinationRoot;
  const root = getDefaultReposDir();
  await mkdir(root, { recursive: true });
  return root;
}
