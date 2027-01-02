import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { STAGED_RUNTIME_MODULES } from '../../packages/core-platform/src/execution-host/daemon-payload.ts';
import { RETIRED_RUNTIME_PATHS } from './cli-release-paths.mjs';
import { blankSourceMapDirectives } from './source-map-directives.mjs';
import { stagedRuntimeFilter } from './staged-runtime-subset.mjs';

function blankCopiedJavaScript(path) {
  const source = readFileSync(path, 'utf8');
  const blanked = blankSourceMapDirectives(source, path);
  if (blanked === source) return;
  const temporaryPath = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temporaryPath, blanked, { flag: 'wx' });
    chmodSync(temporaryPath, lstatSync(path).mode & 0o7777);
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

export function blankSourceMapDirectivesInTree(path) {
  const info = lstatSync(path);
  if (info.isDirectory()) {
    for (const name of readdirSync(path))
      blankSourceMapDirectivesInTree(join(path, name));
  } else if (info.isFile() && /\.(?:js|cjs|mjs)$/i.test(path)) {
    blankCopiedJavaScript(path);
  }
}

export function stageRuntimeModules({ root, targetDir, target }) {
  const linuxTarget = target?.startsWith('linux-') ?? false;
  const copy = (source, destination, filter) => {
    rmSync(destination, { recursive: true, force: true });
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination, { recursive: true, filter });
    if (linuxTarget) blankSourceMapDirectivesInTree(destination);
  };
  const nodeModules = join(targetDir, 'node_modules');
  mkdirSync(nodeModules, { recursive: true });
  for (const path of RETIRED_RUNTIME_PATHS)
    rmSync(join(targetDir, path), { recursive: true, force: true });
  for (const name of STAGED_RUNTIME_MODULES) {
    const source = join(root, 'node_modules', name);
    copy(source, join(nodeModules, name), stagedRuntimeFilter(name, source));
  }
}
