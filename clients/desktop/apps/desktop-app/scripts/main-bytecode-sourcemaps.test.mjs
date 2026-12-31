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
test('the JSON schema and Markdown libraries load from their own files on first use', async (t) => {
  const { rollup } = await import('rollup');
  const { separateMainFilesPlugin } =
    await import('../src/main/build/separate-main-files.ts');
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const dir = await mkdtemp(join(tmpdir(), 'separate-libraries-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = join(repoRoot, 'apps/desktop-app/src/main/probe.ts');
  const bundle = await rollup({
    input: probe,
    plugins: [
      separateMainFilesPlugin(repoRoot),
      {
        name: 'sources',
        resolveId: (source) => source,
        load: (id) =>
          id === probe
            ? `export { default as Ajv } from 'ajv';
    export { default as Ajv2019 } from 'ajv/dist/2019';
    export { default as Ajv2020 } from 'ajv/dist/2020';
    export { default as addFormats } from 'ajv-formats';
    export { fromMarkdown } from 'mdast-util-from-markdown';
    export { gfmFromMarkdown } from 'mdast-util-gfm';
    export { parse, postprocess, preprocess } from 'micromark';
    export { gfm } from 'micromark-extension-gfm';
    export { decodeString } from 'micromark-util-decode-string';`
            : null,
      },
    ],
  });
  await bundle.write({ dir, format: 'cjs', entryFileNames: '_index.js' });
  assert.deepEqual(readdirSync(dir).sort(), [
    '_index.js',
    'json-schema-validator.js',
    'markdown-parser.js',
  ]);
  const loaded = () =>
    Object.keys(require.cache)
      .filter((path) => path.includes('separate-libraries-'))
      .map((path) => path.split(/[\\/]/).at(-1));
  const built = require(join(dir, '_index.js'));
  assert.deepEqual(loaded(), ['_index.js']);

  const schema = {
    type: 'object',
    properties: { at: { type: 'string', format: 'date-time' } },
    required: ['at'],
  };
  const checks = (Ajv, addFormats) => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    return [{ at: '2026-01-02T03:04:05Z' }, { at: 'soon' }, {}].map((value) => [
      validate(value),
      ajv.errorsText(validate.errors),
    ]);
  };
  const originalFormats = require('ajv-formats');
  for (const [name, source] of [
    ['Ajv', 'ajv'],
    ['Ajv2019', 'ajv/dist/2019'],
    ['Ajv2020', 'ajv/dist/2020'],
  ]) {
    const results = checks(built[name], built.addFormats);
    assert.deepEqual(
      results.map(([valid]) => valid),
      [true, false, false],
    );
    assert.deepEqual(results, checks(require(source), originalFormats));
  }
  assert.ok(!loaded().includes('markdown-parser.js'));

  const original = {
    ...(await import('mdast-util-from-markdown')),
    ...(await import('mdast-util-gfm')),
    ...(await import('micromark')),
    ...(await import('micromark-extension-gfm')),
    ...(await import('micromark-util-decode-string')),
  };
  const text =
    '# Title &amp; more\n\n| a | b |\n| - | - |\n| ~~1~~ | www.a.test |\n';
  const tree = (library) =>
    library.fromMarkdown(text, {
      extensions: [library.gfm()],
      mdastExtensions: [library.gfmFromMarkdown()],
    });
  const events = (library) =>
    library
      .postprocess(
        library
          .parse({ extensions: [library.gfm()] })
          .document()
          .write(library.preprocess()(text, 'utf8', true)),
      )
      .map(([kind, token]) => [kind, token.type, token.start, token.end]);
  assert.equal(tree(built).children[1].type, 'table');
  assert.deepEqual(tree(built), tree(original));
  assert.deepEqual(events(built), events(original));
  assert.equal(built.decodeString('a &amp; b'), 'a & b');
});

test('the modules main rarely needs load from their own files on first use', async (t) => {
  const { rollup } = await import('rollup');
  const { separateMainFilesPlugin } =
    await import('../src/main/build/separate-main-files.ts');
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const main = join(repoRoot, 'apps/desktop-app/src/main');
  const dir = await mkdtemp(join(tmpdir(), 'separate-main-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = join(main, 'probe.ts');
  const build = async (code) => {
    const bundle = await rollup({
      input: probe,
      plugins: [
        separateMainFilesPlugin(repoRoot),
        {
          name: 'sources',
          resolveId: (source, importer) =>
            importer ? `${resolve(importer, '..', source)}.ts` : source,
          load: (id) => (id === probe ? code : null),
        },
      ],
    });
    await bundle.write({
      dir,
      format: 'cjs',
      inlineDynamicImports: true,
      entryFileNames: '_index.js',
    });
    return readdirSync(dir).sort();
  };
  const update = `export async function read(query) {
    const { readPacmanRepository } = await import('./updater/linux-pacman-repository');
    return readPacmanRepository(query);
  }`;
  assert.deepEqual(await build(update), [
    '_index.js',
    'linux-pacman-repository.js',
  ]);
  assert.deepEqual(
    await build(`${update}
    export async function start() {
      if (false) await import('./lib/e2e-windows-boundary-diagnostics');
    }`),
    ['_index.js', 'linux-pacman-repository.js'],
  );
  const names = [
    'installE2eWindowsBoundaryDiagnostics',
    'captureBrowserBoundary',
    'observeBrowserCreate',
    'observeLoadedTaskReset',
    'observeProfileOperations',
  ];
  assert.deepEqual(
    await build(`${update}
    export { ${names[0]} } from './lib/e2e-windows-boundary-diagnostics';
    export { ${names.slice(1).join(', ')} } from './lib/e2e-profile-operation-diagnostics';`),
    ['_index.js', 'e2e-diagnostics.js', 'linux-pacman-repository.js'],
  );
  const cached = () =>
    Object.keys(require.cache)
      .filter((path) => path.includes('separate-main-files-'))
      .map((path) => path.split(/[\\/]/).at(-1));
  const built = require(join(dir, '_index.js'));
  assert.deepEqual(cached(), ['_index.js']);
  const diagnostics = require(join(dir, 'e2e-diagnostics.js'));
  assert.deepEqual(Object.keys(diagnostics).sort(), [...names].sort());
  for (const name of names) {
    assert.equal(typeof diagnostics[name], 'function');
    assert.equal(typeof built[name], 'function');
  }
  assert.deepEqual(await built.read({ baseUrl: 'http://updates.invalid' }), {
    kind: 'unusable',
    reason: 'not-configured',
  });
  assert.ok(cached().includes('linux-pacman-repository.js'));
  assert.deepEqual(
    await build(`export { isBroadGlobCall } from '../../../../packages/execution-engine/src/node/claude/code-graph-search-scan';
    export { resolveWindow } from '../../../../packages/core-runtime/src/observability/usage-tab-aggregation';
    export { openCodeApprovalPlugin } from '../../../../packages/desktop-shared/src/node/opencode/approval-plugin';
    export { createCodexBackgroundWorkRegistry } from '../../../../packages/execution-engine/src/node/codex-runtime/background-work-registry';
    export { validateBrowserAutomationCommand } from './browser/actions/automation-validation';`),
    [
      '_index.js',
      'browser-automation-validation.js',
      'code-graph-search-scan.js',
      'codex-background-work-registry.js',
      'e2e-diagnostics.js',
      'linux-pacman-repository.js',
      'opencode-approval-plugin.js',
      'usage-tab-aggregation.js',
    ],
  );
  for (const [file, entry] of [
    [
      'code-graph-search-scan.js',
      'packages/execution-engine/src/node/claude/code-graph-search-scan.ts',
    ],
    [
      'usage-tab-aggregation.js',
      'packages/core-runtime/src/observability/usage-tab-aggregation.ts',
    ],
    [
      'opencode-approval-plugin.js',
      'packages/desktop-shared/src/node/opencode/approval-plugin.ts',
    ],
    [
      'codex-background-work-registry.js',
      'packages/execution-engine/src/node/codex-runtime/background-work-registry.ts',
    ],
    [
      'browser-automation-validation.js',
      'apps/desktop-app/src/main/browser/actions/automation-validation.ts',
    ],
  ]) {
    const source = readFileSync(join(repoRoot, entry), 'utf8');
    const exported = [
      ...source.matchAll(/^export (?:async )?function (\w+)/gm),
    ];
    assert.deepEqual(
      Object.keys(require(join(dir, file))).sort(),
      exported.map(([, name]) => name).sort(),
    );
  }
});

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

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const ts = createRequire(join(REPO_ROOT, 'package.json'))('typescript');

function lowerArrows(code) {
  return require('@babel/core').transformSync(code, {
    plugins: ['@babel/plugin-transform-arrow-functions'],
    babelrc: false,
    configFile: false,
    sourceType: 'unambiguous',
  }).code;
}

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

function ownerBindingRead(node) {
  if (node.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isMetaProperty(node))
    return node.keywordToken === ts.SyntaxKind.NewKeyword;
  if (!ts.isIdentifier(node) || node.text !== 'arguments') return false;
  const { parent } = node;
  return !(
    parent &&
    !ts.isShorthandPropertyAssignment(parent) &&
    parent.name === node
  );
}

function arrowReadsOwner(node, inArrow) {
  if (ownerBindingRead(node)) return inArrow;
  const outer = (child) =>
    arrowReadsOwner(child, inArrow || ts.isArrowFunction(child));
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
  assert.equal(runInNewContext(DESTRUCTURED_HAZARD, {}), 'own');
  assert.throws(
    () => runInNewContext(lowerArrows(DESTRUCTURED_HAZARD), {}),
    (error) => error.name === 'ReferenceError',
  );
  assert.deepEqual(thisArrowDefaults('destructured.ts', DESTRUCTURED_HAZARD), [
    'destructured.ts:3',
  ]);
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

const OWNER_BINDING = /\bthis\b|\barguments\b|\bnew\s*\.\s*target\b/;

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
