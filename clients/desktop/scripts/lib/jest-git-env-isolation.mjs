import {
  removeRepositoryGitEnv,
  useUnsignedGitConfig,
} from './git-repository-env.mjs';
import prepareJestBrandCache from './jest-brand-cache.mjs';
import { createJestRunDataRoot } from './jest-data-root.mjs';
import { removeModelRegistryEnv } from './jest-model-registry-env.mjs';

// Jest globalSetup runs in the parent before workers fork, so the workers (and
// every child process they spawn) inherit the cleaned environment: no
// repository variables, no model registry from the app that started the
// shell (CAN-8239), and Git's global config with signing off. Globals set
// here reach only globalTeardown, which restores the environment.
//
// It also makes the run's data root directory, which every worker's private
// data root goes in, and globalTeardown removes it (CAN-6669).
//
// First it generates the mapped .cache/brand modules when they are missing,
// so a direct `jest <file>` run loads brand imports without the pretest hook
// (CAN-9907).
export default function isolateGitEnv(globalConfig, projectConfig) {
  prepareJestBrandCache(globalConfig, projectConfig);
  removeRepositoryGitEnv(process.env);
  removeModelRegistryEnv(process.env);
  globalThis.canopyRestoreTestGitConfig = useUnsignedGitConfig(process.env);
  globalThis.canopyJestRunDataRoot = createJestRunDataRoot(process.env);
}
