import fs from 'node:fs';
import path from 'node:path';

/**
 * A module the browser bundles must not import a package.json: the bundler
 * ships the whole manifest (the root one is ~12 KB gzipped) to every page
 * that reaches it, whatever single field the import names. The product
 * version reaches the browser through `next.config.ts` instead.
 *
 * `next.config.ts` uses `import.meta.url` and cannot be imported under Jest's
 * CJS transform, so this reads the sources, as `web-build-typecheck.test.ts`
 * does.
 */
const appRoot = path.join(__dirname, '..', '..');
const repoRoot = path.join(appRoot, '..', '..');

const PACKAGE_JSON_IMPORT =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"][^'"]*package\.json['"]/;

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '__tests__' ||
        entry.name === 'test'
      )
        continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) found.push(full);
    }
  };
  walk(directory);
  return found;
}

function sourceRoots(): string[] {
  const roots = [path.join(appRoot, 'src')];
  const walkPackages = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      const full = path.join(directory, entry.name);
      if (fs.existsSync(path.join(full, 'package.json'))) {
        const src = path.join(full, 'src');
        if (fs.existsSync(src)) roots.push(src);
      } else {
        walkPackages(full);
      }
    }
  };
  walkPackages(path.join(repoRoot, 'packages'));
  return roots;
}

describe('package manifests in client-reachable sources', () => {
  it('imports no package.json from the web app or the shared packages', () => {
    const offenders = sourceRoots()
      .flatMap(sourceFiles)
      .filter((file) => PACKAGE_JSON_IMPORT.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(repoRoot, file));
    expect(offenders).toEqual([]);
  });

  it('inlines the product version from the root package.json at build time', () => {
    const config = fs.readFileSync(
      path.join(appRoot, 'next.config.ts'),
      'utf8',
    );
    expect(config).toMatch(
      /import \{ version as canopyVersion \} from '\.\.\/\.\.\/package\.json';/,
    );
    expect(config).toMatch(
      /env:\s*\{\s*NEXT_PUBLIC_CANOPY_VERSION:\s*canopyVersion\s*\}/,
    );
  });
});
