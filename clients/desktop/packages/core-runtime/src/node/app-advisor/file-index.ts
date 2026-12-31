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

/**
 * Main's whole-index mentions cap (`FILE_INDEX_ENTRY_CAPS.mentions` in
 * desktop main's files service): the composer keeps this index in the
 * renderer, so a home with a huge ignored tree must not grow it without
 * bound. Ignored directories are walked last, so the cap drops them first.
 */
const APP_ADVISOR_FILE_INDEX_MAX_ENTRIES = 100_000;

/** The search inputs the Orchestrator home index walks with (its mentions matcher). */
export type AppAdvisorFileIndexInputs = (
  signal: AbortSignal,
) => Promise<
  Pick<FilesystemSearchInputs, 'matcher' | 'listIgnoredPathEntries'>
>;

export interface AppAdvisorFileIndexOptions {
  readonly dataRoot: string;
  /**
   * The daemon's directory search inputs; absent on a daemon that composes
   * none, where the read refuses as `capability_unavailable` (never an empty
   * index that would look like an empty home).
   */
  readonly inputs: () => AppAdvisorFileIndexInputs | undefined;
  /** Tests only: a smaller page. */
  readonly limits?: { pageFiles?: number; pageBytes?: number };
}

/** `<data>/app-workspaces/app-advisor/home`, the managed home main's `getAppAdvisorHomeDir` names. */
export function appAdvisorHomeDir(dataRoot: string): string {
  return join(dataRoot, 'app-workspaces', APP_ADVISOR_PROJECT_ID, 'home');
}

/**
 * `core.appAdvisor.fileIndex.get` (CAN-9909): the Orchestrator home walked
 * as desktop main's `buildFileIndexes` walked it for the configuration
 * composer, one Git-aware root named after the App Advisor project, with the
 * mentions matcher. Main's attachments root was never part of the composer
 * index, so it is not walked. A home that does not exist yet answers no
 * files. Pages stay below one frame; the caller admits the peer first.
 */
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
