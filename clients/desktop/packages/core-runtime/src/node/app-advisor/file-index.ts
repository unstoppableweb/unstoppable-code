import { join } from 'node:path';
import type { CoreAppAdvisorFileIndexGetResult as Result } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext as Context } from '../../runtime/types';
import {
  deferIgnoredDirectories,
  readIgnoredPathMatcher,
  walkFileIndex,
  type FilesystemSearchInputs,
} from '../filesystem/file-search';
import { createFileIndexPages } from '../workspace/baseline-file-index';

type Repo = Result['repos'][number];

const APP_ADVISOR_FILE_INDEX_MAX_ENTRIES = 100_000;

export type AppAdvisorFileIndexInputs = (
  signal: AbortSignal,
) => Promise<
  Pick<FilesystemSearchInputs, 'matcher' | 'listIgnoredPathEntries'>
>;

export interface AppAdvisorFileIndexOptions {
  readonly dataRoot: string;
  readonly inputs: () => AppAdvisorFileIndexInputs | undefined;
  readonly limits?: { pageFiles?: number; pageBytes?: number };
}

export function appAdvisorHomeDir(dataRoot: string): string {
  return join(dataRoot, 'app-workspaces', APP_ADVISOR_PROJECT_ID, 'home');
}

export function createAppAdvisorFileIndexReader(
  options: AppAdvisorFileIndexOptions,
): (params: { cursor?: string }, context: Context) => Promise<Result> {
  const pages = createFileIndexPages<Repo>(options.limits);
  const root = appAdvisorHomeDir(options.dataRoot);
  return async ({ cursor }, context) => {
    if (cursor !== undefined)
      return pages.next(context, APP_ADVISOR_PROJECT_ID, cursor);
    const inputs = options.inputs();
    if (!inputs)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          "This background service can't list the Orchestrator's files. Quit and reopen the app.",
        retry: { kind: 'never' },
      });
    const { matcher, listIgnoredPathEntries: list } = await inputs(
      context.signal,
    );
    const isIgnored = await readIgnoredPathMatcher(
      list ? (): Promise<readonly string[]> => list(root) : null,
    );
    const walked = await walkFileIndex(
      { absolutePath: root, excludedDescendantRoots: [] },
      { matcher: deferIgnoredDirectories(matcher, isIgnored) },
      APP_ADVISOR_FILE_INDEX_MAX_ENTRIES,
    );
    const repo: Repo = {
      repoId: APP_ADVISOR_PROJECT_ID,
      repoName: APP_ADVISOR_PROJECT_ID,
      absolutePath: root,
      rootKind: 'git-repo',
      truncated: walked.truncated,
      files: walked.files.map(({ relativePath, filename, absolutePath }) => ({
        relativePath,
        filename,
        absolutePath,
        isIgnored: isIgnored(relativePath),
      })),
    };
    return pages.first(context, APP_ADVISOR_PROJECT_ID, [repo]);
  };
}
