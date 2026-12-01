import { createRequire } from 'node:module';
import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_WEB_APP_DIR = join(REPO_ROOT, 'apps/web');
const SUPPORT_ASSET_DIRECTORIES = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
const PACKAGE_DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

function manifestDeclaresPdfJs(manifestPath) {
  if (!existsSync(manifestPath)) return false;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return PACKAGE_DEPENDENCY_FIELDS.some((field) =>
    Object.hasOwn(manifest?.[field] ?? {}, 'pdfjs-dist'),
  );
}

function resolveInstalledPackageDir(webAppDir) {
  const uiRichManifest = resolve(
    webAppDir,
    '../../packages/ui-rich/package.json',
  );
  const ownerManifest = manifestDeclaresPdfJs(uiRichManifest)
    ? uiRichManifest
    : join(webAppDir, 'package.json');
  const requireFromOwner = createRequire(ownerManifest);
  try {
    return dirname(requireFromOwner.resolve('pdfjs-dist/package.json'));
  } catch (error) {
    throw new Error('Unable to resolve the installed pdfjs-dist package.', {
      cause: error,
    });
  }
}

function inspectPackage(packageDir) {
  let packageJson;
  try {
    packageJson = JSON.parse(
      readFileSync(join(packageDir, 'package.json'), 'utf8'),
    );
  } catch (error) {
    throw new Error('Unable to read the pdfjs-dist package version.', {
      cause: error,
    });
  }
  const version = packageJson?.version;
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('Unable to resolve the pdfjs-dist package version.');
  }
  const workerSource = join(packageDir, 'build/pdf.worker.min.mjs');
  if (!existsSync(workerSource)) {
    throw new Error(`Unable to resolve PDF.js worker source: ${workerSource}`);
  }
  for (const directory of SUPPORT_ASSET_DIRECTORIES) {
    const assetSource = join(packageDir, directory);
    if (!existsSync(assetSource)) {
      throw new Error(
        `Unable to resolve PDF.js support asset directory ${directory}: ${assetSource}`,
      );
    }
  }
  return { version, workerSource };
}

export function preparePdfWorker({
  destinationDir,
  packageDir = resolveInstalledPackageDir(DEFAULT_WEB_APP_DIR),
} = {}) {
  if (!destinationDir) {
    throw new Error('PDF.js worker destinationDir is required.');
  }
  const { version, workerSource } = inspectPackage(packageDir);
  const preserveGitkeep = existsSync(join(destinationDir, '.gitkeep'));
  rmSync(destinationDir, { recursive: true, force: true });
  mkdirSync(destinationDir, { recursive: true });
  if (preserveGitkeep) writeFileSync(join(destinationDir, '.gitkeep'), '');
  const destination = join(destinationDir, 'pdf.worker.min.mjs');
  copyFileSync(workerSource, destination);
  for (const directory of SUPPORT_ASSET_DIRECTORIES) {
    cpSync(join(packageDir, directory), join(destinationDir, directory), {
      recursive: true,
    });
  }
  return { version, destination };
}

export function prepareWebPdfWorker({
  webAppDir = DEFAULT_WEB_APP_DIR,
  packageDir = resolveInstalledPackageDir(webAppDir),
} = {}) {
  const { version } = inspectPackage(packageDir);
  const publicRoot = join(webAppDir, 'public/pdf-worker');
  mkdirSync(publicRoot, { recursive: true });
  for (const entry of readdirSync(publicRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== version) {
      rmSync(join(publicRoot, entry.name), { recursive: true, force: true });
    }
  }
  return preparePdfWorker({
    destinationDir: join(publicRoot, version),
    packageDir,
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { version, destination } = prepareWebPdfWorker();
  process.stdout.write(`Prepared PDF.js ${version} worker at ${destination}\n`);
}
