// ---------------------------------------------------------------------------
// Retired Portal URLs answer 410 (CAN-5986).
//
// Shipped desktops, mobile builds and open browser tabs still call the Portal
// routes under `/api/v1/portal/**` and `/api/v1/[brandNamespace]/portal/**`.
// Each of them must get `410 { code: 'portal_retired' }` with `no-store` on
// every method, at the tree root and on nested paths, without touching auth
// or the database: old desktops back off on exactly this answer.
// ---------------------------------------------------------------------------

jest.mock('@/lib/observability/instrumented-route', () => ({
  makeInstrumentedRoute: () => (_endpoint: string, handler: unknown) => handler,
}));
// Any auth or database access fails the test.
jest.mock('@/lib/prisma', () => ({
  get prisma(): never {
    throw new Error('the Portal tombstone must not read the database');
  },
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: (): never => {
    throw new Error('the Portal tombstone must not authenticate');
  },
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: (): never => {
    throw new Error('the Portal tombstone must not authenticate');
  },
}));

import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as brandTree from '@/app/api/v1/[brandNamespace]/portal/[[...path]]/route';
import * as plainTree from '@/app/api/v1/portal/[[...path]]/route';

const METHODS = [
  'GET',
  'HEAD',
  'OPTIONS',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
] as const;
/** Methods that carry no request body in these calls. */
const BODYLESS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
type RouteModule = Record<(typeof METHODS)[number], unknown>;

function isHandler(
  value: unknown,
): value is (request: Request, context: unknown) => Promise<Response> {
  return typeof value === 'function';
}

const TREES: ReadonlyArray<{
  name: string;
  module: RouteModule;
  base: string;
  params: (path: string[] | undefined) => Record<string, unknown>;
}> = [
  {
    name: '/api/v1/[brandNamespace]/portal',
    module: brandTree,
    base: '/api/v1/canopy/portal',
    params: (path) => ({ brandNamespace: 'canopy', path }),
  },
  {
    name: '/api/v1/portal',
    module: plainTree,
    base: '/api/v1/portal',
    params: (path) => ({ path }),
  },
];

const PATHS: ReadonlyArray<string[] | undefined> = [
  undefined,
  ['sessions'],
  ['browser', 'sessions', 'session-1', 'commands', 'command-1'],
];

describe('retired Portal URLs', () => {
  for (const tree of TREES) {
    for (const method of METHODS) {
      for (const path of PATHS) {
        const url = `https://app.example.test${tree.base}${
          path ? `/${path.join('/')}` : ''
        }`;
        it(`${method} ${url.replace('https://app.example.test', '')} answers 410 portal_retired`, async () => {
          const handler = tree.module[method];
          if (!isHandler(handler)) throw new Error(`${method} is not exported`);
          const response = await handler(
            new Request(url, {
              method,
              headers: { authorization: 'Bearer csk_old_desktop' },
              ...(BODYLESS.has(method) ? {} : { body: '{"type":"heartbeat"}' }),
            }),
            { params: Promise.resolve(tree.params(path)) },
          );
          expect(response.status).toBe(410);
          expect(response.headers.get('cache-control')).toBe('no-store');
          expect(await response.json()).toEqual({ code: 'portal_retired' });
        });
      }
    }
  }
});

// Next.js routes a matched static or dynamic segment before an optional
// catch-all, so the tombstone covers only paths no other route file owns. The
// Portal route files are deleted (CAN-5986), so the catch-all must be the only
// route file left under each retired tree.
describe('route files under the retired trees', () => {
  const API_ROOT = join(__dirname, '../../../app/api/v1');
  const ROOTS = [
    join(API_ROOT, 'portal'),
    join(API_ROOT, '[brandNamespace]/portal'),
  ];
  const CATCH_ALL = '[[...path]]/route.ts';

  function routeFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return routeFiles(path);
      return entry.name === 'route.ts' ? [path] : [];
    });
  }

  for (const root of ROOTS) {
    it(`${relative(API_ROOT, root)}: only the tombstone answers`, () => {
      expect(routeFiles(root)).toEqual([join(root, CATCH_ALL)]);
    });
  }
});
