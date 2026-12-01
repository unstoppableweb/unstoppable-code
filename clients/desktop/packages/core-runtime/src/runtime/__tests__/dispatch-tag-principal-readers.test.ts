/**
 * A caller's `dispatchTagPrincipal` picks only the dispatch tag bucket. Only
 * the tag scope reads it and only the daemon control plane sets it, so every
 * receipt, ledger owner, lease and keyed outcome stays keyed on `principalId`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(__dirname, '../../../../..');
const READERS = ['packages/core-runtime/src/runtime/dispatch-tag-scope.ts'];
const WRITERS = [
  'packages/core-runtime/src/node/daemon/control-plane.ts',
  'packages/protocol/src/canopy-core/common.ts',
];
const DAEMON = 'apps/core-daemon/src/daemon.ts';

/** A property read (`x.dispatchTagPrincipal`), not a call of the helper. */
const READ = /(?:\.|\?\.)dispatchTagPrincipal\b(?!\s*\()/;
/** An object key, shorthand property or destructuring of the property. */
const WRITE =
  /(?<![.\w])dispatchTagPrincipal\s*[:?]|[{,]\s*dispatchTagPrincipal\s*[,}]|\{[^}]*\bdispatchTagPrincipal\b[^}]*\}\s*=/;

function productionSources(): string[] {
  return execFileSync(
    'git',
    ['ls-files', '--', 'apps/*/src/**.ts', 'packages/*/src/**.ts'],
    { cwd: REPO, encoding: 'utf8' },
  )
    .split('\n')
    .filter(
      (path) =>
        path.length > 0 &&
        !path.includes('__tests__') &&
        !path.includes('__scratch__') &&
        !/\.(test|spec)\.ts$/.test(path),
    );
}

function filesMatching(pattern: RegExp, sources: readonly string[]): string[] {
  return sources.filter((path) =>
    readFileSync(join(REPO, path), 'utf8')
      .split('\n')
      .some((line) => pattern.test(line)),
  );
}

describe('the dispatch tag principal (CAN-7201)', () => {
  const sources = productionSources();

  it('scans the production sources', () => {
    expect(sources).toEqual(expect.arrayContaining([...READERS, ...WRITERS]));
  });

  it('is read only by the tag scope', () => {
    expect(filesMatching(READ, sources)).toEqual(READERS);
  });

  it('is set only by the daemon control plane and the schema', () => {
    expect(filesMatching(WRITE, sources).sort()).toEqual([...WRITERS].sort());
  });

  it('is chosen by the daemon but never written there', () => {
    expect(sources).toContain(DAEMON);
    expect(filesMatching(WRITE, [DAEMON])).toEqual([]);
  });

  it('tells a read and a write apart from a call of the tag helper', () => {
    expect(READ.test('caller.dispatchTagPrincipal ?? caller.principalId')).toBe(
      true,
    );
    expect(READ.test('return dispatchTagPrincipal(principalId);')).toBe(false);
    expect(WRITE.test('{ ...caller, dispatchTagPrincipal: X }')).toBe(true);
    expect(WRITE.test(': { ...caller, dispatchTagPrincipal };')).toBe(true);
    expect(WRITE.test('  dispatchTagPrincipal: SCHEMA.optional(),')).toBe(true);
    expect(WRITE.test('const { dispatchTagPrincipal } = caller;')).toBe(true);
    expect(WRITE.test('dispatchTagPrincipal(principal)')).toBe(false);
    expect(
      WRITE.test('dispatchTagPrincipalFor: (identity) => identity.peer'),
    ).toBe(false);
  });
});
