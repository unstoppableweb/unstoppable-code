#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Generates the committed "which top-level paths does Canopy web own?" module
// consumed by `apps/web/src/hosted/storefront/storefront-redirect.ts`.
//
// WHY THIS IS GENERATED, NOT HAND-MAINTAINED
//
// The apex storefront fallback (CAN-2232) redirects any path Canopy does NOT
// own to the e-commerce storefront. That inverts the usual failure direction:
// a route missing from the owned set is not a 404, it is an off-site 301 on a
// live host. Nobody is going to remember to append to a hand-kept list, so the
// list is derived from the route tree and a CI drift check
// (`pnpm run web:routes:check`) fails any PR that adds or removes a top-level
// route without regenerating.
//
// USAGE
//   node scripts/web/generate-owned-routes.mjs            # write the module
//   node scripts/web/generate-owned-routes.mjs --check    # fail on drift
//   node scripts/web/generate-owned-routes.mjs --audit-manifest
//       # post-`next build` ground truth: assert every route in
//       # <NEXT_DIST_DIR|.next>/app-path-routes-manifest.json has an owned
//       # first segment, checked against the COMMITTED module (not a
//       # recompute) so this and --check are genuinely independent.
//       # Skips silently when the manifest is absent — it only exists after a
//       # build, and this module must exist BEFORE build/typecheck/jest.
//   node scripts/web/generate-owned-routes.mjs --audit-manifest --require-manifest
//       # same, but a MISSING manifest is an error. This is the wired form
//       # (`pnpm run web:routes:audit`): post-build, an absent manifest means
//       # the build shape changed and the ground-truth check has silently
//       # stopped running. The lenient skip above only applies to a bare
//       # --audit-manifest invocation.
//
// WIRING
//
// The WRITE and --check paths are deliberately NOT hung off the shared
// dev/build/typecheck/test prefixes: a build that silently self-heals drift
// ships an artifact nobody reviewed, and a write during `test` means the drift
// test can never fail locally. Drift is caught by the standalone
// `pnpm run web:routes:check` (CI: "Web Owned Routes Drift").
//
// --audit-manifest is the exception and IS wired, as `pnpm run build:web`'s
// post-build step (CI: "Web Build"). It only reads, so it cannot self-heal
// anything; it just cross-checks the committed module against the route table
// Next actually produced.
// ---------------------------------------------------------------------------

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
/**
 * Honors `NEXT_DIST_DIR` the same way `apps/web/next.config.ts` does. Hardcoding
 * `.next` made the audit silently self-disable for any build that relocates the
 * dist dir — a missing manifest is a PASS, so the ground-truth check would have
 * evaporated with no signal.
 */
const DEFAULT_MANIFEST_FILE = join(
  REPO_ROOT,
  'apps/web',
  process.env.NEXT_DIST_DIR?.trim() || '.next',
  'app-path-routes-manifest.json',
);

/**
 * Top-level segments Canopy serves that a clean checkout has nothing on disk to
 * infer them from, so they are hardcoded rather than discovered.
 *
 * `_next`: Next.js reserves it for every JS chunk, RSC payload, and optimized
 * image. A 301 on it is catastrophic AND browser-cached.
 *
 * `brand`: `scripts/brand/prepare-brand.mjs` writes the per-brand asset tree to
 * `apps/web/public/brand/<id>/`, which `.gitignore` excludes. Inferring it from
 * `public/` made the emitted module depend on whether the generating machine had
 * run a brand build — present locally, absent in CI, so the drift check flipped
 * on nothing but local state. Production serves `/brand/<id>/logo.svg` either
 * way, so reserve it unconditionally.
 */
const RESERVED_PREFIX_SEGMENTS = ['_next', 'brand'];

/**
 * Top-level segments that belong to the e-commerce storefront and that Canopy
 * must NEVER claim, no matter what the route tree says.
 *
 * This is the third rail of the CAN-2293 rule (see `docs/web-reserved-paths.md`).
 * The other two are static checks on constants and on `next.config.ts` literals;
 * neither can see the most natural way to claim the segment, which is to add a
 * real route at `apps/web/src/app/s/…`. Without this guard that path LAUNDERS
 * the mistake: `pnpm run web:routes:check` goes red, the failure message tells
 * the developer to run `pnpm run web:routes:generate`, and doing exactly as
 * instructed writes `'s'` into `CANOPY_PREFIX_OWNED`. From that moment the
 * storefront fallback stops forwarding ALL of `/s/*` and Canopy swallows the
 * storefront's live site search wholesale — strictly worse than the CAN-2293
 * incident, reached by following CI's own instructions.
 *
 * Enforced in `computeOwnedRoutes()`, so BOTH the write path and `--check` fail.
 * The generator refusing to emit is the point: a guard that only failed the
 * drift check would still be silenced by regenerating.
 *
 * Legacy already-shipped shapes under a ceded segment (`/s/skills`) are claimed
 * via `CANOPY_CURATED_PATH_PREFIXES` in `storefront-redirect.ts`, which is a
 * full-path tier-2a claim and never a first-segment claim — so it is unaffected
 * by this guard, by design.
 */
const RESERVED_STOREFRONT_SEGMENTS = ['s'];

/**
 * Single source of truth for the flat marketing routes. Parsed rather than
 * re-listed here — see `readFlatProductSlugs()`.
 */
export const DEFAULT_FLAT_PRODUCT_SLUGS_FILE = join(
  REPO_ROOT,
  'apps/web/src/content/unstoppable-product-slugs.ts',
);

/**
 * Exact-only segments that are NOT marketing product slugs, so they have no
 * entry in `UNSTOPPABLE_FLAT_PRODUCT_SLUGS` to be derived from.
 *
 * `about`, `code`, and `work` are brand landing surfaces; `terms` is the legal
 * page whose nested `/terms/*` pathnames stay with the storefront. The public
 * `changelog` reserves only its landing path, also leaving nested paths alone.
 */
const NON_PRODUCT_EXACT_ONLY_SEGMENTS = [
  'about',
  'changelog',
  'code',
  'terms',
  'work',
];

/**
 * Fully consume a `[ 'a', 'b', ]` array literal, rejecting ANY token that is
 * not whitespace, a comma, a comment, or a single-quoted string literal.
 *
 * WHY THIS IS A TOTAL PARSE AND NOT A `matchAll` SWEEP
 *
 * Both callers used to `matchAll(/'…'/g)` over the array body and keep whatever
 * they recognized. That silently UNDER-parses: a spread (`...OTHER_SLUGS`), a
 * bare identifier, a `"double-quoted"` string, a `` `template` `` literal, or
 * any mixed expression contributes entries at runtime that this script simply
 * would not see. The TypeScript-side drift tests compare against the real
 * runtime array and stay green, while the generator builds its exact-only set
 * from a SUBSET — and every omitted slug falls through to
 * `prefixSegments.add(name)`, claiming the whole `/<segment>/*` subtree of an
 * apex Canopy SHARES with the e-commerce storefront
 * (`docs/web-reserved-paths.md`). That is the same silent-widening failure
 * class the drift tests exist to prevent, reintroduced one layer down.
 *
 * So the grammar is closed and the parse is total: anything outside it throws.
 * A future edit that this script cannot faithfully represent fails loudly at
 * generate/`--check` time instead of quietly narrowing the owned set.
 *
 * @param {string} literal Array literal INCLUDING its surrounding brackets.
 * @param {{ what: string, file: string, hint: string }} context
 * @returns {string[]}
 */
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
      // The whole point: report the offending text rather than skipping it.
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
        // Match the previous unescaping exactly: `\'` and `\\` collapse, every
        // other escape is preserved verbatim.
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

/**
 * Parse one exported slug array out of the TypeScript leaf module.
 *
 * This list used to be re-typed here, which made it the fourth hand-maintained
 * copy of the same 24 strings (the leaf module, this generator, a test, and the
 * `apps/web/src/app/<slug>/` directories) with nothing pinning them together.
 * Omitting one entry here is NOT a 404: `collectFromAppDir` then falls through
 * to `prefixSegments.add(name)` and Canopy claims the whole `/<segment>/*`
 * subtree of an apex it SHARES with the e-commerce storefront — exactly the
 * failure class `docs/web-reserved-paths.md` exists to prevent, and invisible
 * because the generated module still looks plausible.
 *
 * Read-and-parse rather than `import`, for the same reason
 * `readCommittedOwnedRoutes()` below does it: this script runs under bare node
 * with no TypeScript loader. The leaf module is copy-free and Prettier-stable,
 * so the shape is fixed; a shape change throws rather than silently yielding an
 * empty set (which would make EVERY flat route prefix-owned at once).
 *
 * The array body is parsed TOTALLY (see `parseSingleQuotedStringArray`), so an
 * entry this script cannot represent is an error rather than an omission.
 */
function readSlugArray(constName, { file, emptyConsequence }) {
  const source = readIfExists(file);
  if (source === null) {
    throw new OwnedRoutesError(
      `Marketing slug module not found at ${file}. ` +
        'It is the source of truth for the marketing segments this generator ' +
        'must treat as exact rather than prefix claims.',
    );
  }

  // Anchored on `export const <NAME> = ` so the two lists in this file cannot
  // read each other: `UNSTOPPABLE_FLAT_PRODUCT_SLUGS` is a strict SUBSET of
  // `UNSTOPPABLE_PRODUCT_SLUGS`, and either misread silently narrows an
  // ownership claim on a shared apex.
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

/**
 * Parse `UNSTOPPABLE_PRODUCT_SLUGS` — every published `/products/<slug>` page.
 *
 * These are the enumerated children of the `/products` SPLIT: Canopy serves
 * exactly these pathnames while every other `/products/*` path belongs to the
 * e-commerce storefront (`docs/web-reserved-paths.md`). They are emitted into
 * `CANOPY_EXACT_OWNED` individually, which is what keeps `products` out of the
 * prefix list — see `computeExactChildPaths()`.
 */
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

/**
 * Generated directory segments that own ONLY their exact path, not the subtree
 * beneath it. The one human-curated input to tiers 2/3.
 *
 * These entries are flat compatibility or legal routes. Canopy serves the
 * exact pathname, while the storefront retains every nested pathname beneath
 * the same segment. Owning a whole subtree here would black-hole those pages.
 *
 * @returns {Set<string>}
 */
export function computeExactOnlySegments({
  flatProductSlugsFile = DEFAULT_FLAT_PRODUCT_SLUGS_FILE,
} = {}) {
  return new Set([
    ...NON_PRODUCT_EXACT_ONLY_SEGMENTS,
    ...readFlatProductSlugs({ file: flatProductSlugsFile }),
  ]);
}

/**
 * Top-level segments that are an exact-path SPLIT with the e-commerce
 * storefront: Canopy serves an enumerated set of children and NOTHING else
 * under the segment, including the segment root.
 *
 * WHY THESE ARE NOT PREFIX SEGMENTS
 *
 * `/products/*` used to be emitted as a bare `products` entry in
 * `CANOPY_PREFIX_OWNED`, which is a whole-subtree claim — the exact opposite of
 * what `docs/web-reserved-paths.md` records, and of what the shipped app does.
 * It only worked because `isCanopyOwned()` in `storefront-redirect.ts` carries a
 * `firstSegment === 'products'` special case that narrows the claim back down
 * before the prefix set is ever consulted. Correctness rested entirely on that
 * one branch: any second consumer of `CANOPY_PREFIX_OWNED` that read it at face
 * value would silently claim the storefront's whole `/products/*` subtree on an
 * apex Canopy does not solely own.
 *
 * So the generator emits what is actually true. `products` never enters the
 * prefix set, each owned `/products/<slug>` is enumerated in
 * `CANOPY_EXACT_OWNED`, and `CANOPY_PREFIX_OWNED` keeps ONE meaning with no
 * exceptions: every entry is a whole-subtree claim. The storefront-redirect
 * special case stays as a belt-and-braces narrowing, but nothing depends on it
 * anymore — the exact entries answer the same question first.
 *
 * The slugs are parsed from the leaf module rather than re-listed, for the same
 * reason the flat slugs are: a hand-kept copy that omits an entry does not 404,
 * it 301s a live Canopy product page off-site.
 *
 * @returns {Map<string, string[]>} segment -> owned child pathnames
 */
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

/**
 * Directory names starting with `.` are normally not routes, but `.well-known`
 * is: `apps/web/src/app/.well-known/[brandNamespace]/...` serves per-brand
 * association files. Prefix-owned because `[brandNamespace]` matches any single
 * segment, so the whole subtree is ours.
 */
const DOT_DIRECTORY_ALLOWLIST = new Set(['.well-known']);

/** Depth-1 file conventions that materialize a route at the site root. */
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

/**
 * Route groups — `(marketing)` — organize files without adding a URL segment,
 * so their children are hoisted to the parent depth.
 *
 * Intercepting routes — `(.)photo`, `(..)feed`, `(...)cart` — are NOT groups.
 * A naive `^\(.+\)$` can swallow them; the explicit dots-only check below plus
 * the "no nested parens" character class keeps them out.
 */
function isRouteGroup(name) {
  const match = /^\(([^()]+)\)$/.exec(name);
  if (!match) return false;
  // `(.)`, `(..)`, `(...)` are intercepting-route markers, not group names.
  return !/^\.+$/.test(match[1]);
}

/** `(.)photo`, `(..)feed`, `(..)(..)x`, `(...)cart`. */
function isInterceptingRoute(name) {
  return /^\(\.{1,3}\)/.test(name) || /^\(\.\.\)\(\.\.\)/.test(name);
}

/** `[slug]`, `[...all]`, `[[...opt]]`. */
function isDynamicSegment(name) {
  return name.startsWith('[');
}

/**
 * Parallel route slots — `@modal` — render into a layout, not a URL segment.
 *
 * KNOWN GAP, deliberately not a hard-fail. A slot's CHILDREN can materialize
 * real URLs: `app/@slot/settings/page.tsx` serves `/settings`, which this skip
 * would leave out of both tiers and therefore 301 off-site. The analogous
 * depth-1 hazard for dynamic segments IS a hard-fail below, so the asymmetry is
 * intentional rather than an oversight:
 *
 * - The common shape (`app/@modal/default.tsx`, rendering into the root layout)
 *   adds no URL segment and is already covered by the `/` exact entry, so
 *   hard-failing on any depth-1 `@` directory would reject legitimate, correct
 *   Next code — a false positive on a check whose whole value is being trusted.
 * - Distinguishing "slot with routable children" from "slot that only fills a
 *   layout" means resolving which layout renders the slot, which this
 *   filesystem walk deliberately does not model.
 *
 * There are no `@` directories under `apps/web/src/app` today. The net for this
 * case is the post-build `--audit-manifest` cross-check, which reads the route
 * table Next actually produced and flags any built route whose first segment is
 * unowned. If a parallel slot with routable children is ever added, that check
 * is what catches it — revisit this function then.
 */
function isParallelSlot(name) {
  return name.startsWith('@');
}

/**
 * Private folders. Implemented as the underscore RULE rather than a `__tests__`
 * special case on purpose: hardcoding the one folder we happen to have today
 * means the next `_internal/` or `_components/` leaks into the owned set.
 */
function isPrivateFolder(name) {
  return name.startsWith('_');
}

function readDirSorted(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

/**
 * Collect owned routes from the Next `app` directory, hoisting route groups so
 * their children count as depth 1.
 */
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
        // THE load-bearing invariant. A top-level `[slug]` would make every
        // path "owned", silently disabling the storefront fallback with zero
        // failing tests anywhere. Fail the generator instead.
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

      // `favicon.ico/`, `assetlinks.json/`, `badge.svg/` — a directory whose
      // name carries a file extension is a single route handler, not a subtree.
      if (name.includes('.') && !DOT_DIRECTORY_ALLOWLIST.has(name)) {
        exactPaths.add(`/${name}`);
        continue;
      }

      // An exact-path split with the storefront: enumerate the owned children
      // and never claim the segment. See `computeExactChildPaths()`.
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

/** Static assets served straight off `apps/web/public`. */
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

/**
 * Compute the owned-route sets. Exported for the generator's own tests.
 *
 * @returns {{ prefixSegments: string[], exactPaths: string[] }}
 */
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

  // Rail 3 of the reserved-path rule. Checked AFTER collection so it covers
  // every source the segment could enter from (`app/`, `public/`, and the
  // hardcoded reserved list) rather than just the app-router walk.
  //
  // Both tiers are checked. A prefix claim (`app/s/search/`) takes the whole
  // subtree; an exact claim (an extensionless `public/s`, which lands in
  // `exactPaths` as `/s`) takes the storefront's search ROOT. The second is
  // exotic, but it is the same class of claim and costs one condition to cover.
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

  // The split segments must never reach the prefix tier from ANY source. The
  // app-router walk cannot put them there, but `public/products/` would, and
  // that is a one-directory mistake away from a bare subtree claim on a shared
  // apex. Checked after collection so it covers every source, exactly like the
  // ceded-segment guard above.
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

  // A segment that owns its whole subtree makes an exact entry under it
  // redundant. Drop the duplicate so the emitted module has one answer per
  // path and the tier-3 list stays readable.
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

/** Emit Prettier-compatible single-quoted string literals. */
function quote(value) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function formatList(values) {
  if (values.length === 0) return '[]';
  return `[\n${values.map((value) => `  ${quote(value)},`).join('\n')}\n]`;
}

/** Render the committed TypeScript module. */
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

/**
 * Post-build ground truth. `.next/app-path-routes-manifest.json` is the real
 * route table Next produced, so every first segment in it must be owned. It
 * cannot be the generator's INPUT (it only exists after `next build`, but
 * `proxy.ts` imports the generated module, so the module must exist before
 * build, typecheck, and jest) — but it is a free after-the-fact cross-check.
 */
/**
 * Parse the two exported arrays out of the COMMITTED generated module.
 *
 * The audit deliberately reads this rather than calling `computeOwnedRoutes()`.
 * Recomputing from disk makes the audit and `--check` two views of the same
 * function, so a hand-edit that DELETES an entry from the committed module
 * passes the audit — the shipped app imports the committed module, not the
 * generator. Reading the artifact the app actually consumes makes the two
 * checks genuinely independent.
 *
 * Regex rather than an import because this is a `.ts` file and the script runs
 * under bare node. The shape is fixed by `renderOwnedRoutesModule`, and a shape
 * change throws here rather than silently producing an empty owned set.
 */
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
    // Matches exactly the two shapes `formatList` emits — `[]`, or `[` NEWLINE
    // ... NEWLINE `]` — rather than any bracket pair.
    //
    // Two failure modes were ruled out here, in order:
    //   1. `[^\]]*` (original) could not match a `]` at all, so a legal asset
    //      name like `public/hero[1].png` — which collectFromPublicDir adds
    //      verbatim — failed the parse with a misleading "shape changed".
    //   2. A bare lazy `[\s\S]*?\]` fixes that but stops at the FIRST `];`
    //      anywhere, so a value containing `];` truncated the capture. The
    //      truncated text then yielded no complete quoted literals and
    //      readArray returned `[]` — silently wrong, and the exact opposite of
    //      this function's contract of failing loudly.
    //
    // Requiring the newline before `]` closes both: an in-value `];` is never
    // line-initial, because formatList indents every entry by two spaces.
    const match = new RegExp(
      `export const ${constName}: readonly string\\[\\] = (\\[\\]|\\[\\n[\\s\\S]*?\\n\\]);`,
    ).exec(source);
    if (!match) {
      throw new OwnedRoutesError(
        `Could not parse ${constName} out of ${outputFile}. The generated ` +
          'module shape changed; update readCommittedOwnedRoutes().',
      );
    }
    // Total parse, same as the flat-slug reader: a `matchAll` sweep would keep
    // whatever it recognized and drop the rest, so a hand-edit that introduced
    // any other expression would shrink the owned set the audit checks against
    // without saying so.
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

/**
 * Does a built route PATTERN serve this exact pathname?
 *
 * Only a SINGLE dynamic segment (\`[productSlug]\`) counts as a wildcard. A
 * catch-all (\`[...slug]\`, \`[[...slug]]\`) spans arbitrary depth, so it can
 * never be shown to stay inside an enumerated set and is left unmatched on
 * purpose — the audit should flag it.
 */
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
    // Next SYNTHESIZES `_`-prefixed entries for its own file conventions:
    // `not-found.tsx` becomes `/_not-found`, and the built-in global error
    // boundary becomes `/_global-error`. Neither is a URL anyone can request.
    // They can never be a real gap either, because a `_`-prefixed folder is
    // private in the app router and therefore unroutable — so a leading
    // underscore in the manifest is always Next's, never an authored route.
    // (`_next` is separately in the owned prefix set for the asset path.)
    if (first.startsWith('_')) continue;
    // The built shape of an exact-path split. `/products/[productSlug]` is one
    // dynamic route, but the pathnames Canopy actually serves under it are
    // exactly the enumerated `CANOPY_EXACT_OWNED` entries — every other
    // `/products/*` pathname correctly 301s to the storefront. Matching the
    // pattern against the owned paths keeps that route from being reported as
    // unowned WITHOUT needing to know which segments are split: the owned data
    // answers it.
    //
    // Narrow by construction. A static sibling (`/products/domainer-club`), a
    // deeper pattern (`/products/[productSlug]/reviews`), and a catch-all all
    // fail to match and are still flagged.
    if (
      route.includes('[') &&
      [...exactOwned].some((pathname) => routePatternServes(route, pathname))
    ) {
      continue;
    }
    // A dynamic first segment cannot be represented in either tier; the
    // generator already hard-fails on those, so treat it as unowned here too.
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
    // Audit the COMMITTED module, not the freshly computed set — see
    // readCommittedOwnedRoutes(). `owned` above is only used by --check.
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
      // `build:web` passes --require-manifest so a missing manifest is an
      // ERROR there: post-build, its absence means the build shape changed and
      // the ground-truth check has quietly stopped running. Standalone runs
      // (no build output) keep the lenient skip.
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
