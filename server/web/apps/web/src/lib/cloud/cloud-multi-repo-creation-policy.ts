export const CLOUD_MULTI_REPO_PROJECTS_ENV =
  'CLOUD_MULTI_REPO_PROJECTS_ENABLED';

export function isCloudMultiRepoProjectCreationEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    return env[CLOUD_MULTI_REPO_PROJECTS_ENV] === 'true';
  } catch {
    return false;
  }
}
