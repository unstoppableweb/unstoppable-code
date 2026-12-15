import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, relative } from 'node:path';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import {
  flattenBytecodeMap,
  prepareMainSourcemaps,
  removeMainUploadFiles,
} from '../../../scripts/lib/main-sourcemaps.mjs';

const require = createRequire(import.meta.url);
test('Electron bytecode and fallback exception frames resolve to the original TypeScript lines', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'main-map-golden-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'probe.ts');
  const lines = [
    'export function first() {',
    '  const unicode = "astral 🐈 UTF-16";',
    '  throw new Error("main map probe " + unicode);',
    '}',
    'export function second() {',
    '  first();',
    '}',
    'second();',
  ];
  await writeFile(entry, lines.join('\n'));
  const out = join(root, 'out');
  // Use the production plugin, compiler, loader and the repo-pinned Electron.
  const { build } = await import('electron-vite');
  const config = {
    main: {
      root: resolve('.'),
      esbuild: { keepNames: true, charset: 'utf8' },
      build: {
        outDir: out,
        sourcemap: 'hidden',
        minify: true,
        bytecode: { removeBundleJS: false },
        rollupOptions: {
          input: entry,
          output: { entryFileNames: 'index.js', inlineDynamicImports: true },
        },
      },
    },
  };
  const configPath = join(root, 'electron.vite.config.mjs');
  await writeFile(configPath, 'export default ' + JSON.stringify(config));
  await build({ configFile: configPath });
  const electron = require('electron');
  const run = spawnSync(electron, [join(out, 'index.js')], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.notEqual(run.status, 0);
  const frames = [...run.stderr.matchAll(/index\.jsc:(\d+):(\d+)/g)];
  assert.ok(frames.length >= 3, run.stderr);
  const code = await readFile(join(out, '_index.js'), 'utf8');
  assert.ok(
    code.includes('🐈'),
    'Probe must exercise an emitted non-BMP UTF-16 pair',
  );
  const raw = JSON.parse(await readFile(join(out, 'index.js.map'), 'utf8'));
  const converted = flattenBytecodeMap(code, raw);
  const trace = new TraceMap(converted);
  const positions = frames.slice(0, 3).map((frame) =>
    originalPositionFor(trace, {
      line: Number(frame[1]),
      column: Number(frame[2]) - 1,
    }),
  );
  assert.deepEqual(
    positions.map((position) => position.line),
    [3, 6, 8],
  );
  for (const position of positions)
    assert.ok(position.source.endsWith('/probe.ts'), position.source);
  // The unconverted map must not silently report plausible but wrong source lines.
  assert.notDeepEqual(
    frames.slice(0, 3).map(
      (frame) =>
        originalPositionFor(new TraceMap(raw), {
          line: Number(frame[1]),
          column: Number(frame[2]) - 1,
        }).line,
    ),
    [3, 6, 8],
  );
  const fallback = spawnSync(electron, [join(out, '_index.js')], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const fallbackFrames = [
    ...fallback.stderr.matchAll(/_index\.js:(\d+):(\d+)/g),
  ];
  assert.ok(fallbackFrames.length >= 3, fallback.stderr);
  assert.deepEqual(
    fallbackFrames.slice(0, 3).map(
      (frame) =>
        originalPositionFor(new TraceMap(raw), {
          line: Number(frame[1]),
          column: Number(frame[2]) - 1,
        }).line,
    ),
    [3, 6, 8],
  );
  const bytecodeId = '11111111-1111-4111-8111-111111111111';
  const fallbackId = '22222222-2222-4222-8222-222222222222';
  await writeFile(
    join(out, 'index.js.map'),
    JSON.stringify({
      ...raw,
      chunk_id: fallbackId,
      x_canopy_bytecode_chunk_id: bytecodeId,
    }),
  );
  const upload = join(root, 'upload');
  assert.equal(prepareMainSourcemaps(out, upload), 2);
  assert.equal(
    JSON.parse(await readFile(join(upload, 'index.jsc.js.map'), 'utf8'))
      .chunk_id,
    bytecodeId,
  );
  assert.equal(
    JSON.parse(await readFile(join(upload, '_index.js.map'), 'utf8')).chunk_id,
    fallbackId,
  );
  await writeFile(join(upload, 'unrelated.txt'), 'not an upload artifact');
  removeMainUploadFiles(upload);
  assert.deepEqual(await readdir(upload), ['unrelated.txt']);
});

// CAN-9199: main's build lowers every arrow to a function
// (canopy:main-bytecode-arrows in apps/desktop-app/electron.vite.config.ts)
// and declares the captured `this` alias in the enclosing function's body. A
// parameter default runs before that body, so an arrow in a method's default
// parameter that reads `this` throws ReferenceError in the built app only:
// Jest and tsc run the source and pass. #13487 shipped one in
// ChatStateV2Backend.view, and every chat state read in the built app failed.
const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const ts = createRequire(join(REPO_ROOT, 'package.json'))('typescript');

/** The transform the main build applies, with the plugin's options. */
function lowerArrows(code) {
  return require('@babel/core').transformSync(code, {
    plugins: ['@babel/plugin-transform-arrow-functions'],
    babelrc: false,
    configFile: false,
    sourceType: 'unambiguous',
  }).code;
}

// Main's sources: the desktop app's tree (main imports shared, preload and
// renderer helpers), the daemon modules it bundles, and the workspace packages.
const SOURCE_ROOTS = [
  'apps/desktop-app/src',
  'apps/core-daemon/src',
  ...readdirSync(join(REPO_ROOT, 'packages')).map(
    (name) => `packages/${name}/src`,
  ),
];
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '__tests__',
  '__scratch__',
  'dist',
]);

function* sourceFiles(directory) {
  for (const name of readdirSync(directory)) {
    if (SKIPPED_DIRECTORIES.has(name)) continue;
    const path = join(directory, name);
    // Links could reach outside the checkout or dangle; main's sources are
    // plain files.
    const entry = lstatSync(path);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (
      entry.isFile() &&
      /\.[cm]?tsx?$/.test(name) &&
      !name.endsWith('.d.ts')
    )
      yield path;
  }
}

/** Functions that own `this`; an arrow's alias lands in their body. */
function ownsThis(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/**
 * Whether `node` reads from inside an arrow what the transform aliases in its
 * owner's body: `this`, `arguments` or `new.target`.
 */
function ownerBindingRead(node) {
  if (node.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isMetaProperty(node))
    return node.keywordToken === ts.SyntaxKind.NewKeyword;
  if (!ts.isIdentifier(node) || node.text !== 'arguments') return false;
  // A property name such as `x.arguments` or `{ arguments: 1 }` is no read.
  const { parent } = node;
  return !(
    parent &&
    !ts.isShorthandPropertyAssignment(parent) &&
    parent.name === node
  );
}

/** Whether `node` reads its owner's bindings from inside an arrow. */
function arrowReadsOwner(node, inArrow) {
  if (ownerBindingRead(node)) return inArrow;
  const outer = (child) =>
    arrowReadsOwner(child, inArrow || ts.isArrowFunction(child));
  // A nested function or class binds its own `this`; only its computed
  // names and `extends` clause run in the enclosing scope.
  if (ownsThis(node))
    return node.name !== undefined && ts.isComputedPropertyName(node.name)
      ? outer(node.name)
      : false;
  if (ts.isClassLike(node))
    return (
      (node.heritageClauses ?? []).some((clause) =>
        clause.types.some((type) => outer(type.expression)),
      ) ||
      node.members.some(
        (member) =>
          member.name !== undefined &&
          ts.isComputedPropertyName(member.name) &&
          outer(member.name),
      )
    );
  return ts.forEachChild(node, outer) === true;
}

/**
 * `file:line` of each parameter the lowered build breaks: its default, or a
 * default nested in its destructuring, has an arrow that reads `this`,
 * `arguments` or `new.target`.
 */
function thisArrowDefaults(file, code) {
  const source = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found = [];
  const visit = (node) => {
    if (ownsThis(node))
      for (const parameter of node.parameters)
        if (arrowReadsOwner(parameter, false))
          found.push(
            `${file}:${source.getLineAndCharacterOfPosition(parameter.getStart()).line + 1}`,
          );
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const HAZARD = `class Store {
  constructor() { this.log = 'own'; }
  read(from = () => this.log) { return from(); }
}
result = new Store().read();`;

const SAFE = `class Store {
  constructor() { this.log = 'own'; }
  read(readFrom) {
    const from = readFrom ?? (() => this.log);
    return from();
  }
}
result = new Store().read();`;

const DESTRUCTURED_HAZARD = `class Store {
  constructor() { this.log = 'own'; }
  read({ from = () => this.log } = {}) { return from(); }
}
result = new Store().read();`;

test('the main build breaks an arrow default that reads this, and the body form survives', () => {
  assert.equal(runInNewContext(HAZARD, {}), 'own');
  assert.throws(
    () => runInNewContext(lowerArrows(HAZARD), {}),
    (error) =>
      error.name === 'ReferenceError' &&
      /_this\d* is not defined/.test(error.message),
  );
  assert.equal(runInNewContext(lowerArrows(SAFE), {}), 'own');
  assert.deepEqual(thisArrowDefaults('hazard.ts', HAZARD), ['hazard.ts:3']);
  assert.deepEqual(thisArrowDefaults('safe.ts', SAFE), []);
  // A default inside a destructured parameter runs before the body too.
  assert.equal(runInNewContext(DESTRUCTURED_HAZARD, {}), 'own');
  assert.throws(
    () => runInNewContext(lowerArrows(DESTRUCTURED_HAZARD), {}),
    (error) => error.name === 'ReferenceError',
  );
  assert.deepEqual(thisArrowDefaults('destructured.ts', DESTRUCTURED_HAZARD), [
    'destructured.ts:3',
  ]);
  // `arguments` and `new.target` get the same body alias.
  for (const code of [
    `function g(a, f = () => arguments[0]) { return f(); }\nresult = g(1);`,
    `function G(f = () => new.target) { this.t = f(); }\nresult = new G().t;`,
  ]) {
    assert.notEqual(runInNewContext(code, {}), undefined);
    assert.throws(
      () => runInNewContext(lowerArrows(code), {}),
      (error) => error.name === 'ReferenceError',
    );
    assert.deepEqual(thisArrowDefaults('owner.ts', code), ['owner.ts:1']);
  }
  // Computed names and `extends` of a nested class or method run outside it.
  assert.deepEqual(
    thisArrowDefaults(
      'outer.ts',
      `class A {
        a(x = { [(() => this.k)()]() {} }) {}
        b(x = class extends (() => this.Base)() {}) {}
        c(x = { y: (() => 1)(), arguments: 2 }) {}
      }`,
    ),
    ['outer.ts:2', 'outer.ts:3'],
  );
  // `this` read directly, or by an arrow inside a nested function or class,
  // is not the hazard.
  assert.deepEqual(
    thisArrowDefaults(
      'other.ts',
      `class A {
        a(x = this.v) {}
        b(x = function () { return () => this; }) {}
        c(x = class { m() { return () => this; } }) {}
        d() { const f = (y = () => this.v) => y; }
      }`,
    ),
    [],
  );
});

// Files that could hold the hazard: an arrow and one of the owner's bindings.
const OWNER_BINDING = /\bthis\b|\barguments\b|\bnew\s*\.\s*target\b/;

/** Each broken default under `roots` of `base`, as `relative/path:line`. */
function scanSources(base, roots) {
  const found = [];
  for (const root of roots) {
    const directory = join(base, root);
    try {
      statSync(directory);
    } catch {
      continue;
    }
    for (const file of sourceFiles(directory)) {
      const code = readFileSync(file, 'utf8');
      if (!code.includes('=>') || !OWNER_BINDING.test(code)) continue;
      found.push(...thisArrowDefaults(relative(base, file), code));
    }
  }
  return found.sort();
}

test('the source scan reports a broken default of each kind', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'main-arrow-defaults-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'src', 'nested'), { recursive: true });
  const files = {
    'src/this.ts': 'class A {\n  a(f = () => this.v) {}\n}\n',
    'src/arguments.ts': 'function g(a, f = () => arguments[0]) {}\n',
    'src/nested/new-target.tsx': 'function G(f = () => new.target) {}\n',
    'src/fine.ts': 'function h(f = (x: number) => x) {}\n',
  };
  for (const [name, code] of Object.entries(files))
    writeFileSync(join(base, name), code);
  assert.deepEqual(scanSources(base, ['src', 'absent']), [
    'src/arguments.ts:1',
    'src/nested/new-target.tsx:1',
    'src/this.ts:2',
  ]);
});

test("no source main bundles has a default parameter whose arrow reads its owner's this", () => {
  const found = scanSources(REPO_ROOT, SOURCE_ROOTS);
  assert.deepEqual(
    found,
    [],
    'Move the default into the body (param ?? (() => this.x)); the main build lowers arrows and the default would throw ReferenceError.',
  );
});
