import {
  removeRepositoryGitEnv,
  useUnsignedGitConfig,
} from './git-repository-env.mjs';
import prepareJestBrandCache from './jest-brand-cache.mjs';
import { createJestRunDataRoot } from './jest-data-root.mjs';
import { removeModelRegistryEnv } from './jest-model-registry-env.mjs';

export default function isolateGitEnv(globalConfig, projectConfig) {
  prepareJestBrandCache(globalConfig, projectConfig);
  removeRepositoryGitEnv(process.env);
  removeModelRegistryEnv(process.env);
  globalThis.canopyRestoreTestGitConfig = useUnsignedGitConfig(process.env);
  globalThis.canopyJestRunDataRoot = createJestRunDataRoot(process.env);
}
