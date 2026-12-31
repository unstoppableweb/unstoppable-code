import * as fs from 'fs';
import * as path from 'path';
import { assertCommitReachable, fetchRepoRevision } from '../lib/git';
import { isPathInside } from '../lib/path-safety';

export interface GitSubdirSource {
  url: string;
  path: string;
  ref?: string;
  sha?: string;
  reachableFrom?: string;
}

export const GIT_SUBDIR_INVALID_MESSAGE =
  "This plugin's source location is not valid. Ask its marketplace publisher to fix it.";
export const GIT_SUBDIR_FETCH_FAILED_MESSAGE =
  "This plugin's pinned version could not be downloaded from its repository.";
export const REVIEWED_REVISION_UNAVAILABLE_MESSAGE =
  'The reviewed version of this plugin could not be downloaded.';
export const GIT_SUBDIR_FOLDER_MISSING_MESSAGE =
  "This plugin's folder was not found in its repository.";

class GitSubdirRefusal extends Error {}

export async function materializeGitSubdir(
  source: GitSubdirSource,
  stageDir: string,
  cacheDir: string,
  options: { followRedirects: boolean },
): Promise<string> {
  let placed = false;
  try {
    let commit: string;
    try {
      if (source.reachableFrom !== undefined && source.sha !== undefined)
        await assertCommitReachable(
          source.url,
          `${stageDir}.reach`,
          source.sha,
          source.reachableFrom,
          { followRedirects: options.followRedirects },
        );
      commit = await fetchRepoRevision(
        source.url,
        stageDir,
        { commitSha: source.sha, ref: source.ref },
        { followRedirects: options.followRedirects },
      );
    } catch (error) {
      process.stderr.write(
        `[plugins] git-subdir fetch failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      throw new GitSubdirRefusal(
        source.reachableFrom === undefined
          ? GIT_SUBDIR_FETCH_FAILED_MESSAGE
          : REVIEWED_REVISION_UNAVAILABLE_MESSAGE,
      );
    }
    const stageReal = await fs.promises.realpath(stageDir);
    const gitReal = path.join(stageReal, '.git');
    let subdirReal: string;
    try {
      subdirReal = await fs.promises.realpath(
        path.join(stageReal, ...source.path.split('/').filter(Boolean)),
      );
    } catch {
      throw new GitSubdirRefusal(GIT_SUBDIR_FOLDER_MISSING_MESSAGE);
    }
    if (
      !isPathInside(stageReal, subdirReal) ||
      isPathInside(gitReal, subdirReal)
    )
      throw new GitSubdirRefusal(GIT_SUBDIR_INVALID_MESSAGE);
    if (!(await fs.promises.stat(subdirReal)).isDirectory())
      throw new GitSubdirRefusal(GIT_SUBDIR_FOLDER_MISSING_MESSAGE);
    if (subdirReal === stageReal) {
      await fs.promises.rename(stageDir, cacheDir);
    } else {
      await fs.promises.rename(subdirReal, cacheDir);
      placed = true;
      await fs.promises.rename(gitReal, path.join(cacheDir, '.git'));
    }
    placed = true;
    return commit;
  } catch (error) {
    if (placed)
      await fs.promises
        .rm(cacheDir, { recursive: true, force: true })
        .catch(() => undefined);
    if (error instanceof GitSubdirRefusal) throw error;
    process.stderr.write(
      `[plugins] git-subdir install failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    throw new Error(GIT_SUBDIR_FOLDER_MISSING_MESSAGE);
  } finally {
    await fs.promises.rm(stageDir, { recursive: true, force: true });
  }
}
