#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const DEFAULT_APP_DIR = join(REPO_ROOT, 'apps/web/src/app');
export const DEFAULT_PUBLIC_DIR = join(REPO_ROOT, 'apps/web/public');
export const DEFAULT_OUTPUT_FILE = join(
  REPO_ROOT,
  'apps/web/src/lib/generated/owned-routes.ts',
);
const DEFAULT_MANIFEST_FILE = join(
  REPO_ROOT,
  'apps/web',
  process.env.NEXT_DIST_DIR?.trim() || '.next',
  'app-path-routes-manifest.json',
);

const RESERVED_PREFIX_SEGMENTS = ['_next', 'brand'];

const RESERVED_STOREFRONT_SEGMENTS = ['s'];

export const DEFAULT_FLAT_PRODUCT_SLUGS_FILE = join(
  REPO_ROOT,
  'apps/web/src/content/unstoppable-product-slugs.ts',
);

const NON_PRODUCT_EXACT_ONLY_SEGMENTS = [
  'about',
  'changelog',
  'code',
  'terms',
  'work',
];

function parseSingleQuotedStringArray(literal, context) {
  const fail = (detail) => {
    throw new OwnedRoutesError(
      `Could not fully parse ${context.what} in ${context.file}: ${detail}.\n` +
        'This generator only understands single-quoted string literals, ' +
        'commas, whitespace, and comments inside that array.\n' +
        'Anything else (a spread, an identifier, a double-quoted or template ' +
        'string, a computed expression) would leave entries INVISIBLE to the ' +
        'generator while still existing at runtime, so the emitted owned-route ' +
        'set would silently claim `/<segment>/*` subtrees that belong to the ' +
        'e-commerce storefront. See docs/web-reserved-paths.md.\n' +
        context.hint,
    );
  };

  if (!literal.startsWith('[') || !literal.endsWith(']')) {
    fail('the captured text is not a bracketed array literal');
  }
  const body = literal.slice(1, -1);

  const values = [];
  let index = 0;
  let expectValue = true;

  while (index < body.length) {
    const char = body[index];

    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      index += 1;
      continue;
    }

    if (char === '/' && body[index + 1] === '/') {
      const end = body.indexOf('\n', index);
      index = end === -1 ? body.length : end + 1;
      continue;
    }

    if (char === '/' && body[index + 1] === '*') {
      const end = body.indexOf('*/', index + 2);
      if (end === -1) fail(`unterminated block comment at offset ${index}`);
      index = end + 2;
      continue;
    }

    if (char === ',') {
      if (expectValue) {
        fail(`unexpected "," at offset ${index}`);
      }
      expectValue = true;
      index += 1;
      continue;
    }

    if (char !== "'") {
      const snippet = body.slice(index, index + 32).split('\n')[0];
      fail(`unsupported token at offset ${index}: ${JSON.stringify(snippet)}`);
    }

    if (!expectValue) {
      fail(`missing "," before the entry at offset ${index}`);
    }

    let cursor = index + 1;
    let value = '';
    let closed = false;
    while (cursor < body.length) {
      const inner = body[cursor];
      if (inner === '\\') {
        const next = body[cursor + 1];
        if (next === undefined) break;
        value += next === "'" || next === '\\' ? next : `\\${next}`;
        cursor += 2;
        continue;
      }
      if (inner === "'") {
        closed = true;
        cursor += 1;
        break;
      }
      if (inner === '\n') break;
      value += inner;
      cursor += 1;
    }
    if (!closed) {
      fail(`unterminated string literal at offset ${index}`);
    }

    values.push(value);
    expectValue = false;
    index = cursor;
  }

  return values;
}

function readSlugArray(constName, { file, emptyConsequence }) {
  const source = readIfExists(file);
  if (source === null) {
    throw new OwnedRoutesError(
      `Marketing slug module not found at ${file}. ` +
        'It is the source of truth for the marketing segments this generator ' +
        'must treat as exact rather than prefix claims.',
    );
  }

  const match = new RegExp(
    `export const ${constName} = (\\[\\n[\\s\\S]*?\\n\\]) as const;`,
  ).exec(source);
  if (!match) {
    throw new OwnedRoutesError(
      `Could not parse ${constName} out of ${file}. ` +
        'The leaf module shape changed; update readSlugArray() in ' +
        'scripts/web/generate-owned-routes.mjs.',
    );
  }

  const slugs = parseSingleQuotedStringArray(match[1], {
    what: constName,
    file,
    hint:
      'Keep the list a plain array of single-quoted literals, or teach ' +
      'readSlugArray() in scripts/web/generate-owned-routes.mjs to ' +
      'resolve the new form.',
  });
  if (slugs.length === 0) {
    throw new OwnedRoutesError(
      `Parsed an EMPTY ${constName} out of ${file}. ${emptyConsequence} So it ` +
        'fails here instead.',
    );
  }
  return slugs;
}

export function readFlatProductSlugs({
  file = DEFAULT_FLAT_PRODUCT_SLUGS_FILE,
} = {}) {
  return readSlugArray('UNSTOPPABLE_FLAT_PRODUCT_SLUGS', {
    file,
    emptyConsequence:
      'That would make every flat marketing route prefix-owned.',
  });
}

export function readProductSlugs({
  file = DEFAULT_FLAT_PRODUCT_SLUGS_FILE,
} = {}) {
  return readSlugArray('UNSTOPPABLE_PRODUCT_SLUGS', {
    file,
    emptyConsequence:
      'That would hand the whole `/products/*` namespace to the storefront, ' +
      '301ing every Canopy product page off-site.',
  });
}

export function computeExactOnlySegments({
  flatProductSlugsFile = DEFAULT_FLAT_PRODUCT_SLUGS_FILE,
} = {}) {
  return new Set([
    ...NON_PRODUCT_EXACT_ONLY_SEGMENTS,
    ...readFlatProductSlugs({ file: flatProductSlugsFile }),
  ]);
}

export function computeExactChildPaths({
  productSlugsFile = DEFAULT_FLAT_PRODUCT_SLUGS_FILE,
} = {}) {
  return new Map([
    [
      'products',
      readProductSlugs({ file: productSlugsFile }).map(
        (slug) => `/products/${slug}`,
      ),
    ],
  ]);
}

const DOT_DIRECTORY_ALLOWLIST = new Set(['.well-known']);

const ROOT_FILE_ROUTES = new Map([
  ['page', '/'],
  ['robots', '/robots.txt'],
  ['sitemap', '/sitemap.xml'],
  ['opengraph-image', '/opengraph-image'],
  ['twitter-image', '/twitter-image'],
  ['icon', '/icon'],
  ['apple-icon', '/apple-icon'],
]);

const ROUTE_FILE_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'jsx']);

class OwnedRoutesError extends Error {}

function isRouteGroup(name) {
  const match = /^\(([^()]+)\)$/.exec(name);
  if (!match) return false;
  return !/^\.+$/.test(match[1]);
}

function isInterceptingRoute(name) {
  return /^\(\.{1,3}\)/.test(name) || /^\(\.\.\)\(\.\.\)/.test(name);
}

function isDynamicSegment(name) {
  return name.startsWith('[');
}

function isParallelSlot(name) {
  return name.startsWith('@');
}

function isPrivateFolder(name) {
  return name.startsWith('_');
}

function readDirSorted(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

function collectFromAppDir(
  appDir,
  prefixSegments,
  exactPaths,
  exactOnlySegments,
  exactChildPaths,
  groupTrail = [],
) {
  for (const entry of readDirSorted(appDir)) {
    const { name } = entry;

    if (entry.isDirectory()) {
      if (isPrivateFolder(name) || isParallelSlot(name)) continue;
      if (isInterceptingRoute(name)) continue;

      if (isRouteGroup(name)) {
        collectFromAppDir(
          join(appDir, name),
          prefixSegments,
          exactPaths,
          exactOnlySegments,
          exactChildPaths,
          [...groupTrail, name],
        );
        continue;
      }

      if (isDynamicSegment(name)) {
        const where = [...groupTrail, name].join('/');
        throw new OwnedRoutesError(
          `Dynamic segment at depth 1 of the app router: "${where}".\n` +
            'A top-level dynamic route makes every path look Canopy-owned and ' +
            'silently disables the storefront fallback redirect.\n' +
            'Either nest it under a static segment, or redesign the ownership ' +
            'tiers in apps/web/src/hosted/storefront/storefront-redirect.ts before shipping it.',
        );
      }

      if (name.startsWith('.') && !DOT_DIRECTORY_ALLOWLIST.has(name)) continue;

      if (name.includes('.') && !DOT_DIRECTORY_ALLOWLIST.has(name)) {
        exactPaths.add(`/${name}`);
        continue;
      }

      const childPaths = exactChildPaths.get(name);
      if (childPaths) {
        for (const childPath of childPaths) exactPaths.add(childPath);
        continue;
      }

      if (exactOnlySegments.has(name)) {
        exactPaths.add(`/${name}`);
        continue;
      }

      prefixSegments.add(name);
      continue;
    }

    if (!entry.isFile()) continue;

    const lastDot = name.lastIndexOf('.');
    if (lastDot <= 0) continue;
    const base = name.slice(0, lastDot);
    const extension = name.slice(lastDot + 1);
    if (!ROUTE_FILE_EXTENSIONS.has(extension)) continue;

    const routePath = ROOT_FILE_ROUTES.get(base);
    if (routePath) exactPaths.add(routePath);
  }
}

function collectFromPublicDir(publicDir, prefixSegments, exactPaths) {
  if (!existsSync(publicDir)) return;

  for (const entry of readDirSorted(publicDir)) {
    const { name } = entry;
    if (name.startsWith('.')) continue;

    if (entry.isDirectory()) {
      prefixSegments.add(name);
      continue;
    }
    if (entry.isFile()) exactPaths.add(`/${name}`);
  }
}

export function computeOwnedRoutes({
  appDir = DEFAULT_APP_DIR,
  publicDir = DEFAULT_PUBLIC_DIR,
  flatProductSlugsFile = DEFAULT_FLAT_PRODUCT_SLUGS_FILE,
} = {}) {
  const prefixSegments = new Set(RESERVED_PREFIX_SEGMENTS);
  const exactPaths = new Set();
  const exactOnlySegments = computeExactOnlySegments({ flatProductSlugsFile });
  const exactChildPaths = computeExactChildPaths({
    productSlugsFile: flatProductSlugsFile,
  });

  collectFromAppDir(
    appDir,
    prefixSegments,
    exactPaths,
    exactOnlySegments,
    exactChildPaths,
  );
  collectFromPublicDir(publicDir, prefixSegments, exactPaths);

  const cededClaims = RESERVED_STOREFRONT_SEGMENTS.filter(
    (segment) => prefixSegments.has(segment) || exactPaths.has(`/${segment}`),
  );
  if (cededClaims.length > 0) {
    throw new OwnedRoutesError(
      `Route tree claims storefront-owned top-level segment(s): ${cededClaims
        .map((segment) => `"/${segment}"`)
        .join(', ')}.\n` +
        'These segments were ceded to the e-commerce storefront (CAN-2232). ' +
        'Claiming one here makes the storefront fallback stop forwarding the ' +
        "whole subtree, so Canopy silently swallows another product's live " +
        'surface.\n' +
        'A new public share surface belongs under `/share/*`; see ' +
        'docs/web-reserved-paths.md. An already-shipped legacy shape is claimed ' +
        'as a full path in CANOPY_CURATED_PATH_PREFIXES ' +
        '(apps/web/src/hosted/storefront/storefront-redirect.ts), never as a first segment.\n' +
        'There is deliberately NO override. If a ceded segment ever genuinely ' +
        'needs a real Canopy route, that is a decision to re-negotiate apex ' +
        'ownership and update docs/web-reserved-paths.md — not to silence this ' +
        'check.',
    );
  }

  const splitClaims = [...exactChildPaths.keys()].filter(
    (segment) => prefixSegments.has(segment) || exactPaths.has(`/${segment}`),
  );
  if (splitClaims.length > 0) {
    throw new OwnedRoutesError(
      `Route tree claims the whole subtree of split segment(s): ${splitClaims
        .map((segment) => `"/${segment}"`)
        .join(', ')}.\n` +
        'Canopy owns only the enumerated children of these segments; the rest ' +
        'belongs to the e-commerce storefront (docs/web-reserved-paths.md). ' +
        'Emitting the segment itself would claim the whole subtree.\n' +
        'Move the offending route or asset under a Canopy-owned segment, or ' +
        're-negotiate apex ownership and update computeExactChildPaths().',
    );
  }

  for (const path of [...exactPaths]) {
    const first = path.split('/')[1] ?? '';
    if (first && prefixSegments.has(first)) exactPaths.delete(path);
  }

  const collator = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    prefixSegments: [...prefixSegments].sort(collator),
    exactPaths: [...exactPaths].sort(collator),
  };
}

function quote(value) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function formatList(values) {
  if (values.length === 0) return '[]';
  return `[\n${values.map((value) => `  ${quote(value)},`).join('\n')}\n]`;
}

export function renderOwnedRoutesModule({ prefixSegments, exactPaths }) {
  return `// ---------------------------------------------------------------------------
// GENERATED FILE — DO NOT EDIT BY HAND.
//
// Regenerate with:   pnpm run web:routes:generate
// Drift-checked by:  pnpm run web:routes:check  (CI: "Web Owned Routes Drift")
//
// Derived from the \`apps/web/src/app\` route tree and \`apps/web/public\` by
// \`scripts/web/generate-owned-routes.mjs\`. Consumed by
// \`apps/web/src/hosted/storefront/storefront-redirect.ts\` to decide which request paths
// Canopy serves and which fall through to the e-commerce storefront.
//
// Adding a route is the normal Next workflow plus one regenerate. If you are
// reading this because CI failed, run the generate command and commit the diff.
// ---------------------------------------------------------------------------

/**
 * Top-level path segments Canopy owns along with everything beneath them.
 * Compared against \`pathname.split('/')[1]\`, so entries carry no slashes.
 *
 * EVERY ENTRY HERE IS A WHOLE-SUBTREE CLAIM, WITH NO EXCEPTIONS. On the shared
 * \`unstoppable.ai\` apex that is a claim against the e-commerce storefront, so a
 * segment Canopy owns only PART of must never appear in this list — its owned
 * pathnames are enumerated in \`CANOPY_EXACT_OWNED\` instead.
 *
 * \`/products/*\` is the worked example and the reason this note exists: Canopy
 * serves the generated \`/products/<slug>\` pages while every other product path
 * is the storefront's, so \`products\` is deliberately ABSENT here and each owned
 * slug is listed below. A consumer may read this list at face value.
 * See docs/web-reserved-paths.md.
 */
export const CANOPY_PREFIX_OWNED: readonly string[] = ${formatList(prefixSegments)};

/**
 * Exact pathnames Canopy owns. Ownership stops at the path itself, so
 * \`/terms\` stays with Canopy while \`/terms/dpa\` falls to the storefront, and
 * \`/products/teams\` stays with Canopy while \`/products/domainer-club\` falls to
 * the storefront.
 *
 * Entries are not all depth 1: a segment split with the storefront contributes
 * its owned children here rather than a prefix entry above.
 */
export const CANOPY_EXACT_OWNED: readonly string[] = ${formatList(exactPaths)};
`;
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

export function readCommittedOwnedRoutes({
  outputFile = DEFAULT_OUTPUT_FILE,
} = {}) {
  const source = readIfExists(outputFile);
  if (source === null) {
    throw new OwnedRoutesError(
      `Committed owned-routes module not found at ${outputFile}. ` +
        'Run `pnpm run web:routes:generate`.',
    );
  }

  const readArray = (constName) => {
    const match = new RegExp(
      `export const ${constName}: readonly string\\[\\] = (\\[\\]|\\[\\n[\\s\\S]*?\\n\\]);`,
    ).exec(source);
    if (!match) {
      throw new OwnedRoutesError(
        `Could not parse ${constName} out of ${outputFile}. The generated ` +
          'module shape changed; update readCommittedOwnedRoutes().',
      );
    }
    return parseSingleQuotedStringArray(match[1], {
      what: constName,
      file: outputFile,
      hint:
        'This file is generated — do not hand-edit it. Run ' +
        '`pnpm run web:routes:generate`.',
    });
  };

  return {
    prefixSegments: readArray('CANOPY_PREFIX_OWNED'),
    exactPaths: readArray('CANOPY_EXACT_OWNED'),
  };
}

function routePatternServes(pattern, pathname) {
  const patternSegments = pattern.split('/');
  const pathSegments = pathname.split('/');
  if (patternSegments.length !== pathSegments.length) return false;

  return patternSegments.every((segment, index) =>
    /^\[[^[\].]+\]$/.test(segment) ? true : segment === pathSegments[index],
  );
}

export function auditBuildManifest({
  manifestFile = DEFAULT_MANIFEST_FILE,
  owned = readCommittedOwnedRoutes(),
} = {}) {
  const raw = readIfExists(manifestFile);
  if (raw === null) return { skipped: true, missing: [] };

  const manifest = JSON.parse(raw);
  const prefixOwned = new Set(owned.prefixSegments);
  const exactOwned = new Set(owned.exactPaths);
  const missing = [];

  for (const route of Object.values(manifest)) {
    if (typeof route !== 'string' || !route.startsWith('/')) continue;
    const first = route.split('/')[1] ?? '';
    if (first === '' || prefixOwned.has(first) || exactOwned.has(route)) {
      continue;
    }
    if (first.startsWith('_')) continue;
    if (
      route.includes('[') &&
      [...exactOwned].some((pathname) => routePatternServes(route, pathname))
    ) {
      continue;
    }
    missing.push(route);
  }

  return { skipped: false, missing: [...new Set(missing)].sort() };
}

function main(argv) {
  const check = argv.includes('--check');
  const audit = argv.includes('--audit-manifest');
  const requireManifest = argv.includes('--require-manifest');

  let owned;
  try {
    owned = computeOwnedRoutes();
  } catch (error) {
    if (error instanceof OwnedRoutesError) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }

  if (audit) {
    let committed;
    try {
      committed = readCommittedOwnedRoutes();
    } catch (error) {
      if (error instanceof OwnedRoutesError) {
        process.stderr.write(`${error.message}\n`);
        return 1;
      }
      throw error;
    }

    const result = auditBuildManifest({ owned: committed });
    if (result.skipped) {
      if (requireManifest) {
        process.stderr.write(
          `Owned-routes manifest audit REQUIRED but no manifest at ${DEFAULT_MANIFEST_FILE}.\n` +
            'Expected it after a web build. If the build output moved, set NEXT_DIST_DIR\n' +
            'or update DEFAULT_MANIFEST_FILE in scripts/web/generate-owned-routes.mjs.\n',
        );
        return 1;
      }
      process.stdout.write(
        `Owned-routes manifest audit skipped (no manifest at ${DEFAULT_MANIFEST_FILE}).\n`,
      );
      return 0;
    }
    if (result.missing.length > 0) {
      process.stderr.write(
        'Built routes whose top-level segment is NOT in the owned set:\n' +
          result.missing.map((route) => `  ${route}`).join('\n') +
          '\nThese would 301 to the storefront. Run `pnpm run web:routes:generate`.\n',
      );
      return 1;
    }
    process.stdout.write('Owned-routes manifest audit passed.\n');
    return 0;
  }

  const rendered = renderOwnedRoutesModule(owned);

  if (check) {
    const current = readIfExists(DEFAULT_OUTPUT_FILE);
    if (current === rendered) {
      process.stdout.write('Owned routes are up to date.\n');
      return 0;
    }
    process.stderr.write(
      'Owned routes are out of date.\n' +
        (current === null
          ? `Missing ${DEFAULT_OUTPUT_FILE}.\n`
          : 'The committed module does not match the current route tree.\n') +
        'Run `pnpm run web:routes:generate` and commit the result.\n',
    );
    return 1;
  }

  writeFileSync(DEFAULT_OUTPUT_FILE, rendered, 'utf8');
  process.stdout.write(`Wrote ${DEFAULT_OUTPUT_FILE}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
