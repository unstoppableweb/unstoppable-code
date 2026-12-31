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
import { blankSourceMapDirectives } from './source-map-directives.mjs';
import {
  isSourceMapFile,
  stagedRuntimeFilter,
} from './staged-runtime-subset.mjs';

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

export function stageCodeGraphRuntime({ root, targetDir, target }) {
  const linuxTarget = target?.startsWith('linux-') ?? false;
  const copy = (source, destination, filter) => {
    rmSync(destination, { recursive: true, force: true });
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination, { recursive: true, filter });
    if (linuxTarget) blankSourceMapDirectivesInTree(destination);
  };
  copy(
    join(root, 'packages', 'desktop-shared', 'resources', 'code-graph'),
    join(targetDir, 'resources', 'code-graph'),
    (sourcePath) => !isSourceMapFile(sourcePath),
  );
  const nodeModules = join(targetDir, 'node_modules');
  mkdirSync(nodeModules, { recursive: true });
  rmSync(join(nodeModules, '@typescript', 'native'), {
    recursive: true,
    force: true,
  });
  for (const name of STAGED_RUNTIME_MODULES) {
    const source = join(root, 'node_modules', name);
    copy(source, join(nodeModules, name), stagedRuntimeFilter(name, source));
  }
}
