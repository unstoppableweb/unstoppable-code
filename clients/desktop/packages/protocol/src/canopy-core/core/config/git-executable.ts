import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH,
  type WorkerGitExecutableSource,
} from '../../worker/git-executable';
import { inherentOperationErrorSchema } from '../shared';
import { CONFIG_GRANTS } from './operations';

/*
 * `core.config.gitExecutable.select` (CAN-9912): Settings' Browse for a Git
 * executable. The desktop shell shows the file dialog; the daemon validates
 * the chosen file with its own Git selection rules and saves it as this
 * machine's `gitExecutablePath` preference, the one the daemon and main both
 * select with. Daemon-only: Electron main composes no handler, and an
 * outage is a refusal, never main's own write.
 */

/**
 * Why the daemon refused the chosen file, for the shell's message: not an
 * absolute path, not `git.exe` on Windows, the Apple or Homebrew shim on
 * macOS, missing, not a regular file, not executable by this user, not
 * readable, no `git version` answer, or a failed macOS repository smoke test.
 */
export const CONFIG_GIT_EXECUTABLE_REJECTIONS = [
  'not-absolute',
  'not-git-exe',
  'shim',
  'missing',
  'not-a-file',
  'not-executable',
  'inaccessible',
  'no-version',
  'smoke-failed',
] as const;

export type ConfigGitExecutableRejection =
  (typeof CONFIG_GIT_EXECUTABLE_REJECTIONS)[number];

export const CONFIG_GIT_EXECUTABLE_SELECT_ERROR_CODES = [
  /** `invalid_argument`: the file is not a usable Git; nothing was saved. */
  'core.config.gitExecutable.rejected',
  /** `unavailable`: Git selection or the preference document can't serve now. */
  'core.config.gitExecutable.unavailable',
] as const;

export const ConfigGitExecutableSelectParamsSchema = z.strictObject({
  /** The file the member chose, as the dialog returned it. */
  candidate: z.string().min(1).max(WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH),
});

export type ConfigGitExecutableSelectParams = z.output<
  typeof ConfigGitExecutableSelectParamsSchema
>;

export const ConfigGitExecutableSelectResultSchema = z.strictObject({
  /** The validated Git, as saved (macOS: its resolved real path). */
  path: z.string().min(1).max(WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH),
  /** The `git version …` text it printed. */
  version: z.string().min(1).max(256),
  source: z.literal('browse' satisfies WorkerGitExecutableSource),
});

export type ConfigGitExecutableSelectResult = z.output<
  typeof ConfigGitExecutableSelectResultSchema
>;

/** Daemon-only; never in the desktop's in-process registry. */
export const CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.gitExecutable.select': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      // Saving the same validated path again has the same effect.
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.write],
      params: ConfigGitExecutableSelectParamsSchema,
      result: ConfigGitExecutableSelectResultSchema,
      error: inherentOperationErrorSchema(
        CONFIG_GIT_EXECUTABLE_SELECT_ERROR_CODES,
      ),
    }),
  });
