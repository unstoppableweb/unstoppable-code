#!/usr/bin/env node

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntrypoint } from './is-cli-entrypoint.mjs';
import { loadBrand } from './load-brand.mjs';
import { renderBrandedResources } from './render-branded-resources.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..', '..');
const brandCacheRoot = join(root, '.cache', 'brand');
const brandPrepareLockDir = join(brandCacheRoot, '.prepare.lock');
const lockWaitBuffer = new SharedArrayBuffer(4);
const lockWaitView = new Int32Array(lockWaitBuffer);
const BRAND_PREPARE_LOCK_TIMEOUT_MS = 120_000;
const BRAND_PREPARE_LOCK_STALE_MS = 10 * 60_000;

function parseArgs(argv) {
  const args = {
    brand: process.env.CANOPY_BRAND,
    all: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--brand') {
      args.brand = argv[i + 1];
      i += 1;
    } else if (arg === '--all') {
      args.all = true;
    }
  }
  return args;
}

function listBrandIds() {
  const brandsDir = join(root, 'brands');
  if (!existsSync(brandsDir)) return [];
  return readdirSync(brandsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

function serializableBrand(brand) {
  const clone = { ...brand };
  delete clone.__paths;
  return clone;
}

const THEME_COLOR_TABLES = [
  'primitives',
  'semantic',
  'displayP3',
  'cssBindings',
  'displayP3CssBindings',
];

function splitThemeMode(mode) {
  const isTable = ([name]) => THEME_COLOR_TABLES.includes(name);
  const entries = Object.entries(mode);
  return {
    tokens: Object.fromEntries(entries.filter((entry) => !isTable(entry))),
    tables: Object.fromEntries(entries.filter(isTable)),
  };
}

function writeIfChanged(filePath, content) {
  if (existsSync(filePath) && readFileSync(filePath, 'utf8') === content) {
    return;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function sleep(ms) {
  Atomics.wait(lockWaitView, 0, 0, ms);
}

function lockOwnerIsGone() {
  const ownerFile = join(brandPrepareLockDir, 'owner.json');
  if (!existsSync(ownerFile)) return false;
  const pid = Number(
    /"pid":\s*(\d+)/.exec(readFileSync(ownerFile, 'utf8'))?.[1],
  );
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error?.code === 'ESRCH') return true;
    if (error?.code === 'EPERM') return false;
    throw error;
  }
}

function withBrandPrepareLock(fn) {
  mkdirSync(brandCacheRoot, { recursive: true });
  const startedAt = Date.now();

  while (true) {
    try {
      mkdirSync(brandPrepareLockDir);
      writeFileSync(
        join(brandPrepareLockDir, 'owner.json'),
        `${JSON.stringify(
          { pid: process.pid, startedAt: new Date().toISOString() },
          null,
          2,
        )}\n`,
      );
      break;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : null;
      if (code !== 'EEXIST') {
        throw error;
      }

      try {
        const stats = statSync(brandPrepareLockDir);
        if (
          Date.now() - stats.mtimeMs > BRAND_PREPARE_LOCK_STALE_MS ||
          lockOwnerIsGone()
        ) {
          rmSync(brandPrepareLockDir, { recursive: true, force: true });
          continue;
        }
      } catch (lockError) {
        if (lockError?.code !== 'ENOENT') throw lockError;
        continue;
      }

      if (Date.now() - startedAt > BRAND_PREPARE_LOCK_TIMEOUT_MS) {
        throw new Error(
          `Timed out waiting for brand preparation lock at ${brandPrepareLockDir}`,
        );
      }
      sleep(100);
    }
  }

  try {
    return fn();
  } finally {
    rmSync(brandPrepareLockDir, { recursive: true, force: true });
  }
}

function copyFile(source, target) {
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target);
}

function copyDir(source, target) {
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
}

function materializeDesktopBrand(brand) {
  const brandCacheDir = join(brandCacheRoot, brand.id);
  const resourcesDir = join(brandCacheDir, 'electron-resources');
  mkdirSync(resourcesDir, { recursive: true });

  const logoTarget = join(brandCacheDir, 'logo.svg');
  const appIconTarget = join(resourcesDir, 'icon.png');
  const macIconTarget = join(resourcesDir, 'icon.icns');
  const macIconComposerTarget = join(resourcesDir, 'icon.icon');
  const windowsIconTarget = join(resourcesDir, 'icon.ico');
  const windowsFullIconTarget = join(resourcesDir, 'icon-full.ico');
  const webIconTarget = join(resourcesDir, 'web-icon.png');
  const linuxIconTarget = join(resourcesDir, 'icons');

  copyFile(brand.__paths.logoSvg, logoTarget);
  copyFile(brand.__paths.appIconPng, appIconTarget);
  if (brand.__paths.macIconIcns) {
    copyFile(brand.__paths.macIconIcns, macIconTarget);
  } else {
    rmSync(macIconTarget, { force: true });
  }
  if (brand.__paths.macIconComposer) {
    copyDir(brand.__paths.macIconComposer, macIconComposerTarget);
  } else {
    rmSync(macIconComposerTarget, { recursive: true, force: true });
  }
  if (brand.__paths.windowsIconIco) {
    copyFile(brand.__paths.windowsIconIco, windowsIconTarget);
    copyFile(brand.__paths.windowsIconIco, windowsFullIconTarget);
  } else {
    rmSync(windowsIconTarget, { force: true });
    rmSync(windowsFullIconTarget, { force: true });
  }
  copyFile(brand.__paths.webIconPng, webIconTarget);
  if (brand.__paths.linuxIconDir) {
    copyDir(brand.__paths.linuxIconDir, linuxIconTarget);
  } else {
    rmSync(linuxIconTarget, { recursive: true, force: true });
    mkdirSync(linuxIconTarget, { recursive: true });
    copyFile(brand.__paths.appIconPng, join(linuxIconTarget, '512x512.png'));
  }

  renderBrandedResources(brand, {
    targetResources: join(brandCacheDir, 'resources'),
  });

  const cacheRelativePath = (path) => relative(root, path);

  const light = splitThemeMode(brand.theme.default.light);
  const dark = splitThemeMode(brand.theme.default.dark);
  const themeColorTables = { light: light.tables, dark: dark.tables };

  const desktopBrand = {
    ...serializableBrand(brand),
    theme: {
      ...brand.theme,
      default: {
        ...brand.theme.default,
        light: light.tokens,
        dark: dark.tokens,
      },
    },
    assets: {
      logoSvg: readFileSync(brand.__paths.logoSvg, 'utf8'),
      logoSvgPath: cacheRelativePath(logoTarget),
      ...(brand.__paths.loadingMaskSvg
        ? { loadingMaskSvg: readFileSync(brand.__paths.loadingMaskSvg, 'utf8') }
        : {}),
      appIconPng: cacheRelativePath(appIconTarget),
      macIconIcns: cacheRelativePath(
        brand.__paths.macIconIcns ? macIconTarget : appIconTarget,
      ),
      windowsIconIco: brand.__paths.windowsIconIco
        ? cacheRelativePath(windowsIconTarget)
        : cacheRelativePath(appIconTarget),
      linuxIconDir: cacheRelativePath(linuxIconTarget),
      webIconPng: cacheRelativePath(webIconTarget),
    },
  };

  writeIfChanged(
    join(brandCacheDir, 'current-brand.json'),
    `${JSON.stringify(serializableBrand(brand), null, 2)}\n`,
  );
  writeIfChanged(join(brandCacheDir, 'brand-id.txt'), `${brand.id}\n`);
  writeIfChanged(
    join(brandCacheDir, 'desktop-brand.ts'),
    [
      "import type { BrandDefaultThemeDefinition, BrandThemeDefinition, BrandThemeModeTokens, BrandThemeTokenName, DesktopBrandRuntime } from '@canopy/protocol/brand';",
      '',
      'type ThemeTokens = Pick<BrandThemeModeTokens, BrandThemeTokenName>;',
      `type ThemeColorTable = ${THEME_COLOR_TABLES.map((name) => `'${name}'`).join(' | ')};`,
      '',
      `export const BRAND = ${JSON.stringify(desktopBrand, null, 2)} satisfies Omit<DesktopBrandRuntime, 'theme'> & { theme: Omit<BrandThemeDefinition, 'default'> & { default: Omit<BrandDefaultThemeDefinition, 'light' | 'dark'> & { light: ThemeTokens; dark: ThemeTokens } } };`,
      '',
      '// A separate export, so a bundle that never reads it leaves it out.',
      `export const BRAND_THEME_COLOR_TABLES = ${JSON.stringify(themeColorTables, null, 2)} satisfies Record<'light' | 'dark', Pick<BrandThemeModeTokens, ThemeColorTable>>;`,
      'export default BRAND;',
      '',
    ].join('\n'),
  );
}

function materializeCurrentIndirection(brandId) {
  const currentDir = join(brandCacheRoot, 'current');
  mkdirSync(currentDir, { recursive: true });
  writeIfChanged(
    join(currentDir, 'desktop-brand.ts'),
    [
      `export { BRAND, BRAND_THEME_COLOR_TABLES, default } from '../${brandId}/desktop-brand';`,
      '',
    ].join('\n'),
  );
}

function combineFaviconSvgs(lightSvg, darkSvg) {
  const nest = (svg, className) =>
    svg.trim().replace(/^<svg\b/, `<svg class="${className}"`);
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">',
    '<style>.d{display:none}@media (prefers-color-scheme: dark){.l{display:none}.d{display:inline}}</style>',
    nest(lightSvg, 'l'),
    nest(darkSvg, 'd'),
    '</svg>',
    '',
  ].join('\n');
}

function materializeWebBrandAssets(brand) {
  const publicDir = join(root, 'apps', 'web', 'public', 'brand', brand.id);
  rmSync(publicDir, { recursive: true, force: true });
  mkdirSync(publicDir, { recursive: true });
  copyFile(brand.__paths.logoSvg, join(publicDir, 'logo.svg'));
  copyFile(brand.__paths.appIconPng, join(publicDir, 'icon.png'));
  copyFile(brand.__paths.webIconPng, join(publicDir, 'web-icon.png'));
  if (brand.__paths.faviconLightSvg && brand.__paths.faviconDarkSvg) {
    writeFileSync(
      join(publicDir, 'favicon.svg'),
      combineFaviconSvgs(
        readFileSync(brand.__paths.faviconLightSvg, 'utf8'),
        readFileSync(brand.__paths.faviconDarkSvg, 'utf8'),
      ),
    );
  }
}

function pruneStaleWebBrandAssetDirs(validBrandIds) {
  const publicBrandRoot = join(root, 'apps', 'web', 'public', 'brand');
  if (!existsSync(publicBrandRoot)) return;

  const valid = new Set(validBrandIds);
  for (const entry of readdirSync(publicBrandRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (valid.has(entry.name)) continue;

    rmSync(join(publicBrandRoot, entry.name), {
      recursive: true,
      force: true,
    });
  }
}

function materializeWebBrands() {
  const brands = listBrandIds().map((brandId) =>
    loadBrand(brandId, { repoRoot: root }),
  );
  pruneStaleWebBrandAssetDirs(brands.map((brand) => brand.id));
  for (const brand of brands) {
    materializeWebBrandAssets(brand);
  }

  const webBrands = brands.map((brand) => ({
    ...serializableBrand(brand),
    assets: {
      logoSvgUrl: `/brand/${brand.id}/logo.svg`,
      logoSvgContent: readFileSync(brand.__paths.logoSvg, 'utf8'),
      appIconPngUrl: `/brand/${brand.id}/icon.png`,
      webIconPngUrl: `/brand/${brand.id}/web-icon.png`,
      ...(brand.__paths.faviconLightSvg && brand.__paths.faviconDarkSvg
        ? {
            faviconSvgUrl: `/brand/${brand.id}/favicon.svg`,
          }
        : {}),
    },
  }));

  const hostnameEntries = [];
  for (const brand of webBrands) {
    for (const hostname of brand.web.hostnames) {
      hostnameEntries.push([hostname, brand.id]);
    }
  }

  writeIfChanged(
    join(brandCacheRoot, 'web-brands.ts'),
    [
      "import type { WebBrandRuntime } from '@canopy/protocol/brand';",
      '',
      `export const WEB_BRANDS = ${JSON.stringify(webBrands, null, 2)} satisfies readonly WebBrandRuntime[];`,
      '',
      'const BRAND_BY_ID = new Map(WEB_BRANDS.map((brand) => [brand.id, brand] as const));',
      `export const BRAND_BY_HOSTNAME = new Map<string, WebBrandRuntime>(${JSON.stringify(hostnameEntries)}.map(([hostname, id]) => [hostname, BRAND_BY_ID.get(id)!]));`,
      '',
      'export default { WEB_BRANDS, BRAND_BY_HOSTNAME };',
      '',
    ].join('\n'),
  );
}

function pruneStaleBrandCacheDirs(validBrandIds) {
  if (!existsSync(brandCacheRoot)) return;

  const valid = new Set([...validBrandIds, 'current']);
  for (const entry of readdirSync(brandCacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    if (valid.has(entry.name)) continue;

    rmSync(join(brandCacheRoot, entry.name), {
      recursive: true,
      force: true,
    });
  }
}

export function prepareBrand(brandId, options = {}) {
  const brand = loadBrand(brandId, { repoRoot: root });
  withBrandPrepareLock(() => {
    pruneStaleBrandCacheDirs(listBrandIds());
    materializeDesktopBrand(brand);
    if (options.writeCurrent !== false) {
      materializeCurrentIndirection(brand.id);
    }
    materializeWebBrands();
    if (options.log !== false) {
      const desktopPath = relative(
        root,
        join(brandCacheRoot, brand.id, 'desktop-brand.ts'),
      );
      process.stdout.write(
        `Prepared brand ${brand.id} (${brand.displayName}) at ${desktopPath}\n`,
      );
    }
  });
  return brand;
}

export function prepareAllBrands(options = {}) {
  const brandIds = listBrandIds();
  if (options.currentBrand && !brandIds.includes(options.currentBrand)) {
    throw new Error(
      `Current brand "${options.currentBrand}" was requested but no matching brand pack exists.`,
    );
  }
  const brands = brandIds.map((brandId) =>
    loadBrand(brandId, { repoRoot: root }),
  );
  withBrandPrepareLock(() => {
    pruneStaleBrandCacheDirs(brandIds);
    for (const brand of brands) {
      materializeDesktopBrand(brand);
    }

    const currentBrandId = brandIds.includes(options.currentBrand)
      ? options.currentBrand
      : brandIds.includes('canopy')
        ? 'canopy'
        : brandIds[0];
    if (options.writeCurrent !== false && currentBrandId) {
      materializeCurrentIndirection(currentBrandId);
    }
    materializeWebBrands();
    if (options.log !== false) {
      process.stdout.write(
        `Prepared ${brands.length} brand pack(s): ${brandIds.join(', ')}\n`,
      );
    }
  });
  return brands;
}

if (isCliEntrypoint(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.all) {
    prepareAllBrands({ currentBrand: args.brand });
  } else {
    prepareBrand(args.brand ?? 'canopy');
  }
}
