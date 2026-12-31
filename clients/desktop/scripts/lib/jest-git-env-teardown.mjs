import { removeJestRunDataRoot } from './jest-data-root.mjs';

export default function restoreTestGitConfig() {
  const restore = globalThis.canopyRestoreTestGitConfig;
  globalThis.canopyRestoreTestGitConfig = undefined;
  const root = globalThis.canopyJestRunDataRoot;
  globalThis.canopyJestRunDataRoot = undefined;
  try {
    if (typeof restore === 'function') restore();
  } finally {
    if (typeof root === 'string') removeJestRunDataRoot(root);
  }
}
