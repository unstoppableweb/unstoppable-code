import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';
import { buildSync } from 'esbuild';
import {
  createCanopyDispatcher,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import * as packages from '@canopy/core-runtime/node/catalog/skill-store/package-materializer';
import { resolvePackageCachePath } from '@canopy/core-runtime/node/catalog/skill-store/package-materializer-fs';
import * as storePaths from '@canopy/core-runtime/node/catalog/skill-store/paths';
import { writeRawSkill } from '@canopy/core-runtime/node/catalog/skill-store/skill-service';
import { installPipelinePackageAtomically } from '@canopy/execution-engine/node/pipelines/package-cache';
import {
  classifyError,
  readErrorClassification,
} from '@canopy/protocol/app-errors/classification';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type SkillHostRequest,
} from '@canopy/protocol/canopy-core';
import type { InstallReceipt } from '@canopy/protocol/install-receipt';
import {
  computePipelinePackageDigest,
  pipelinePackageCacheSegments,
} from '@canopy/protocol/pipelines';
import {
  createSkillHostChannel,
  isProvenSkillHostPeer,
  SKILL_HOST_PEER_GRANT,
} from '../../../../../core-daemon/src/skill-host-channel';
import { createSkillOrgCopyHandlers } from '../../../../../core-daemon/src/skill-org-copy-writes';
import * as accountStore from '../../lib/canopy-cloud-account-store';
import * as failures from '../../lib/install-failure-reporting';
import * as mainPaths from '../../lib/paths';
import { createResourceInstallReceiptsStore } from '../../lib/resource-install-receipts';
import { getSkillDir } from '../paths';
import * as lanes from '../resource-lanes';
import * as risk from '../risk';
import {
  createSkillHostResponder,
  type SkillHostResponder,
} from '../skill-host-responder';
import * as installContext from '../skill-install-context';
import {
  runSkillMutation,
  skillMutationHeld,
  skillMutationPending,
} from '../skill-mutations';
import * as gates from '../skill-package-publish-gates';
import { runWithSkillRemoveAdmission } from '../skill-remove-admissions';
import { createSkillTextScreen, screenSkillText } from '../skill-text-screen';

type Call = SkillHostRequest extends infer R
  ? R extends SkillHostRequest
    ? Pick<R, 'method' | 'params'>
    : never
  : never;
type AccountRead = Awaited<
  ReturnType<typeof accountStore.readCanopyCloudAccountWithStatus>
>;
type Resource = Parameters<
  typeof packages.materializeSkillPackageUnlocked
>[0]['resources'][number];

const ORG = {
  kind: 'organization' as const,
  organizationId: '11111111-1111-4111-8111-abcdef111111',
};
const OTHER_ORG = {
  kind: 'organization' as const,
  organizationId: '22222222-2222-4222-8222-abcdef222222',
};
const SHARE = '33333333-3333-4333-8333-333333333333';
const [A, B] = ['custom:app/a', 'custom:app/b'];
const [HASH, HASH_2, HASH_3] = ['a', 'b', 'c'].map((c) => c.repeat(64));
const AT = '2026-12-19T00:00:00.000Z';
const SAFE = '---\nname: Demo\ndescription: Demo\n---\nBody\n';
const SIGNED = `${SAFE}[Get](<https://f.invalid/release)v2?sig=demo>)\n`;
const NAMES = {
  sharedByName: 'D\u2019Arcy',
  ownerName: 'https://bad.example/owner',
  teamName: 'Ops',
};
const DEADLINE = 60_000;
const FAKE_CHECK = `
const { parentPort, workerData } = require('node:worker_threads');
if (workerData === 'throw') throw new Error('crashed');
else if (workerData === 'exit') process.exit(0);
else if (workerData === 'malformed') parentPort.postMessage({ ok: 'true' });
else if (workerData === 'hang') setInterval(() => {}, 1000);
else parentPort.postMessage({ ok: true });
`;

const sha = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const receipt = (localId: string, remoteId = 'r1'): InstallReceipt => ({
  family: 'skills',
  remoteId,
  ownerContext: ORG,
  shareScope: 'organization',
  hash: HASH,
  authorizedAt: AT,
  localResourceIds: [localId],
  localContentHashes: { [localId]: HASH },
  localResourceRoles: { [localId]: 'primary' },
});
const planOf = (
  remoteId = 'r1',
): Extract<
  Call,
  { method: 'applySkillInstallOriginCopy' }
>['params']['plan'] => ({
  accountId: 'acct-1',
  destination: B,
  receipt: { ...receipt(B, remoteId), family: 'skills' },
  previous: { ...receipt(A, remoteId), family: 'skills' },
});
const signedIn = (id?: string): AccountRead => ({
  status: 'ok',
  entry: {
    apiKey: 'k',
    capabilities: [],
    ...(id !== undefined && {
      account: { id, name: 'A', email: 'a@example.test', role: 'DEVELOPER' },
    }),
    createdAt: AT,
    updatedAt: AT,
  },
});

export function registerSkillStoreHostSuite(): void {
  describe('the skill store shared by the app and its background service', () => {
    let root = '';
    let clock = 0;
    let responder: SkillHostResponder;
    let requestId = 0;
    const remote = { raw: SAFE, scoped: false, sourceRemoteId: '' };
    let checks = '';
    let textCheck = '';

    beforeAll(() => {
      checks = fs.mkdtempSync(join(tmpdir(), 'skill-text-check-'));
      textCheck = join(checks, 'check.cjs');
      buildSync({
        entryPoints: [join(__dirname, '../skill-text-screen-worker.ts')],
        outfile: textCheck,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        logLevel: 'silent',
      });
    });
    afterAll(() => fs.rmSync(checks, { recursive: true, force: true }));

    beforeEach(() => {
      root = fs.mkdtempSync(join(tmpdir(), 'skill-store-host-'));
      [clock, requestId] = [0, 0];
      Object.assign(remote, { raw: SAFE, scoped: false, sourceRemoteId: '' });
      jest.spyOn(mainPaths, 'getDataDir').mockReturnValue(root);
      jest.spyOn(lanes, 'skillResourceContextEnabled').mockReturnValue(true);
      const skill = { id: SHARE, name: 'Demo', contentHash: HASH };
      responder = createSkillHostResponder({
        now: () => clock,
        screenSkillText: createSkillTextScreen({ workerPath: textCheck }),
        getSharedSkill: (id) =>
          Promise.resolve({
            id,
            name: 'Demo',
            description: 'Demo',
            rawSkill: remote.raw,
            contentHash: HASH,
            shareScope: 'team',
            createdAt: AT,
            updatedAt: AT,
            owner: { type: 'user', id: 'u1', name: 'Alice' },
            createdBy: { id: 'u1', name: 'Alice', email: null },
            canUpdate: true,
            canDelete: true,
            publicShare: null,
          }),
        getPublicSkillShareSnapshot: () =>
          Promise.resolve({
            name: 'Demo',
            contentHash: HASH,
            rawSkill: remote.raw,
            scopedShare: remote.scoped,
            ...(remote.sourceRemoteId && {
              sourceRemoteId: remote.sourceRemoteId,
            }),
          }),
        getPublicCollectionShareSnapshot: () =>
          Promise.resolve({
            contentHash: HASH_2,
            scopedShare: remote.scoped,
            customSkills: [
              { ...skill, rawSkill: remote.raw },
              { ...skill, id: ORG.organizationId, rawSkill: SIGNED },
            ],
          }),
      });
    });
    afterEach(() => {
      responder.stop();
      fs.rmSync(root, { recursive: true, force: true });
    });

    async function ask(call: Call, over: object = {}): Promise<unknown> {
      let answer: unknown = 'no answer';
      requestId += 1;
      await responder.handle(
        { ...call, parentId: 7, requestId, deadlineAtMs: DEADLINE, ...over },
        (reply) => {
          answer = reply.ok ? reply.result : reply.reason;
          return Promise.resolve();
        },
      );
      return answer;
    }
    const readShared: Call = {
      method: 'getSharedSkill',
      params: { skillId: 'remote-1' },
    };

    test('only safe, public skills are handed over from a share', async () => {
      const readPublic: Call = {
        method: 'getPublicSkillShareSnapshot',
        params: { externalId: SHARE },
      };
      const readMember = (skillId: string): Call => ({
        method: 'getPublicCollectionShareSnapshot',
        params: { externalId: SHARE, skillId },
      });
      const all = [readShared, readPublic, readMember(SHARE)];
      const answers = async (calls = all): Promise<unknown[]> => {
        const out: unknown[] = [];
        for (const call of calls) out.push(await ask(call));
        return out;
      };
      const shown = { name: 'Demo', contentHash: HASH, rawSkill: SAFE };
      expect(await answers()).toEqual([
        { ...shown, id: 'remote-1' },
        shown,
        { contentHash: HASH_2, customSkills: [{ ...shown, id: SHARE }] },
      ]);
      expect(
        await answers([readMember(ORG.organizationId), readMember('missing')]),
      ).toEqual(['denied', 'denied']);
      remote.sourceRemoteId = 'remote-1';
      expect(await ask(readPublic)).toBe('denied');
      remote.sourceRemoteId = '';
      remote.scoped = true;
      expect(await answers(all.slice(1))).toEqual(['denied', 'denied']);
      remote.scoped = false;
      remote.raw = SIGNED;
      expect(await answers()).toEqual(['denied', 'denied', 'denied']);
    });

    describe('checking the text of a shared skill', () => {
      const threads = jest.requireActual<typeof WorkerThreads>(
        'node:worker_threads',
      );
      const { Worker } = threads;
      const running = new Set<WorkerThreads.Worker>();
      const signal = new AbortController().signal;
      let fake = '';
      let started = 0;
      let most = 0;

      beforeEach(() => {
        [started, most] = [0, 0];
        fake = join(root, 'fake.cjs');
        fs.writeFileSync(fake, FAKE_CHECK);
        jest.spyOn(threads, 'Worker').mockImplementation((file, options) => {
          const worker = new Worker(file, options);
          started += 1;
          running.add(worker);
          most = Math.max(most, running.size);
          worker.once('exit', () => running.delete(worker));
          return worker;
        });
      });
      afterEach(async () => {
        const until = Date.now() + 10_000;
        while (running.size > 0 && Date.now() < until)
          await new Promise((done) => setTimeout(done, 20));
        const left = running.size;
        await Promise.all([...running].map((worker) => worker.terminate()));
        expect(left).toBe(0);
      });

      test('a text that takes too long is refused on time, and the app keeps running meanwhile', async () => {
        const deadlineMs = 2_000;
        const startedAt = performance.now();
        let last = startedAt;
        let longestPause = 0;
        const tick = (): void => {
          const now = performance.now();
          longestPause = Math.max(longestPause, now - last);
          last = now;
        };
        const timer = setInterval(tick, 20);
        await expect(
          createSkillTextScreen({ workerPath: textCheck, deadlineMs })(
            '[a](<'.repeat(30_000),
            signal,
          ),
        ).rejects.toMatchObject({ reason: 'denied' });
        tick();
        clearInterval(timer);
        expect(longestPause).toBeLessThan(deadlineMs / 2);
        expect(last - startedAt).toBeLessThan(deadlineMs * 2);
      }, 60_000);

      test('a check that breaks, or is missing from the app, refuses the skill', async () => {
        const check = createSkillTextScreen({ workerPath: fake });
        for (const ending of ['throw', 'exit', 'malformed'])
          await expect(check(ending, signal)).rejects.toMatchObject({
            reason: 'denied',
          });
        await expect(check('fine', signal)).resolves.toBeUndefined();
        await expect(screenSkillText('fine', signal)).rejects.toMatchObject({
          reason: 'denied',
        });
        const shipped = 'skill-text-screen-worker';
        expect(jest.mocked(threads.Worker).mock.lastCall?.[0]).toBe(
          join(__dirname, `../${shipped}.js`),
        );
        const build = fs.readFileSync(
          resolve(__dirname, '../../../../electron.vite.config.ts'),
          'utf8',
        );
        expect(build).toContain(`src/main/skills/${shipped}.ts'`);
        expect(build).toContain(`outfile: '${shipped}.js'`);
      }, 60_000);

      test('at most four texts are checked at once, and waiting does not use up the time of the next', async () => {
        const check = createSkillTextScreen({
          workerPath: fake,
          deadlineMs: 5_000,
        });
        const slow = ['hang', 'hang', 'hang', 'hang'].map((text) =>
          check(text, signal),
        );
        const next = ['a', 'b', 'c'].map((text) => check(text, signal));
        expect(started).toBe(4);
        const ended = await Promise.allSettled(slow);
        expect(ended.map(({ status }) => status)).toEqual(
          slow.map(() => 'rejected'),
        );
        await expect(Promise.all(next)).resolves.toHaveLength(3);
        expect(most).toBe(4);
      }, 60_000);

      test('a request that is given up ends its running check and drops its waiting one', async () => {
        const check = createSkillTextScreen({ workerPath: fake });
        const request = new AbortController();
        const asked = Array.from({ length: 5 }, () =>
          check('hang', request.signal).catch((error: unknown) => error),
        );
        request.abort();
        const expired: unknown = expect.objectContaining({ reason: 'expired' });
        expect(await Promise.all(asked)).toEqual(asked.map(() => expired));
        await expect(check('next', signal)).resolves.toBeUndefined();
        expect(started).toBe(5);
        await expect(check('next', request.signal)).rejects.toEqual(expired);
      }, 60_000);
    });

    test('a request that is late, tampered with or arrives after shutdown is refused', async () => {
      jest.spyOn(lanes, 'skillContextSnapshot').mockImplementation(() => {
        clock = DEADLINE;
        return Promise.resolve(JSON.stringify([1, 2, ORG]));
      });
      const read: Call = { method: 'skillContextSnapshot', params: {} };
      expect(await ask(read)).toBe('expired');
      expect(await ask(readShared)).toBe('expired');
      clock = 0;
      expect(
        await ask({
          ...readShared,
          params: Object.defineProperty({ skillId: 'remote-1' }, '__proto__', {
            value: { a: 1 },
            enumerable: true,
          }),
        }),
      ).toBe('invalid');
      responder.stop();
      expect(await ask(readShared)).toBe('unavailable');
    });

    test('the active workspace is passed on only when it is well formed', async () => {
      const read = jest.spyOn(lanes, 'skillContextSnapshot');
      const check = jest
        .spyOn(lanes, 'assertSkillContextSnapshot')
        .mockResolvedValue(undefined);
      const personal = { kind: 'personal' };
      const bad = [
        '{bad',
        'null',
        JSON.stringify([1, 2]),
        JSON.stringify([1, 2, personal, 3]),
        JSON.stringify([-1, 2, personal]),
        JSON.stringify([1, 1.5, personal]),
        JSON.stringify([1, 2, { ...personal, extra: 1 }]),
        JSON.stringify([1, 2, { kind: 'organization' }]),
        JSON.stringify([1, 2, { ...ORG, organizationId: 'BAD' }]),
      ];
      for (const raw of bad) {
        read.mockResolvedValueOnce(raw);
        expect([
          raw,
          await ask({ method: 'skillContextSnapshot', params: {} }),
        ]).toEqual([raw, 'invalid']);
      }
      read.mockRejectedValueOnce(new Error('boom'));
      expect(await ask({ method: 'skillContextSnapshot', params: {} })).toBe(
        'failed',
      );
      read.mockResolvedValueOnce(JSON.stringify([1, 2, ORG]));
      expect(await ask({ method: 'skillContextSnapshot', params: {} })).toEqual(
        [1, 2, ORG],
      );
      const confirm = (snapshot: unknown): Promise<unknown> =>
        ask(
          {
            method: 'assertSkillContextSnapshot',
            params: { snapshot: [1, 2, ORG] },
          },
          { params: { snapshot } },
        );
      expect(await confirm([1, 2])).toBe('invalid');
      expect(check).not.toHaveBeenCalled();
      expect(await confirm([1, 2, ORG])).toEqual({});
      expect(check).toHaveBeenCalledWith(JSON.stringify([1, 2, ORG]));
    });

    describe('uninstalling a skill', () => {
      const unnamed: InstallReceipt = {
        ...receipt(A),
        localResourceIds: [A, B],
        localContentHashes: { [A]: HASH_2, [B]: HASH },
        localResourceRoles: { [A]: 'primary', [B]: 'dependency' },
      };
      const stored: InstallReceipt = { ...unnamed, ...NAMES };
      const prepare = (
        params: { admission?: string; context?: typeof ORG } = {},
        parentId = 7,
      ): Promise<unknown> =>
        ask(
          {
            method: 'prepareSkillUninstall',
            params: { localId: A, ...params },
          },
          { parentId },
        );
      const checkContext = (context?: typeof ORG): Promise<unknown> =>
        ask({
          method: 'assertStoredSkillContext',
          params: { localId: A, ...(context && { context }) },
        });

      test('answers only the removal the person started, for its own organization', async () => {
        const read = jest
          .spyOn(installContext, 'prepareSkillUninstall')
          .mockResolvedValue({ accountId: 'acct-1', receipt: stored });
        const current = { admission: 'remove-2' };
        expect(await prepare(current)).toBe('changed');
        await runWithSkillRemoveAdmission(
          A,
          { context: ORG, requestKey: 'remove-2' },
          async () => {
            expect([
              await prepare({ admission: 'remove-1' }),
              await prepare(),
              await prepare({ ...current, context: OTHER_ORG }),
            ]).toEqual(['changed', 'changed', 'changed']);
            expect(read).not.toHaveBeenCalled();
            expect(await prepare(current)).toEqual({
              accountId: 'acct-1',
              receipt: { ...receipt(A), localContentHashes: { [A]: HASH_2 } },
            });
            expect(read).toHaveBeenLastCalledWith(A, ORG);
            expect(await prepare(current, 8)).toBe('changed');
            read.mockResolvedValue({
              accountId: 'acct-1',
              receipt: { ...stored, family: 'plugins' },
            });
            expect(await prepare(current)).toBe('denied');
          },
        );
        await runWithSkillRemoveAdmission(A, {}, async () => {
          expect(await prepare({ context: ORG })).toBe('changed');
        });
        expect(await prepare(current)).toBe('changed');
      });

      test.each(['prepareSkillUninstall', 'assertStoredSkillContext'] as const)(
        '%s stops when the workspace, the time or the removal itself changes midway',
        async (method) => {
          const waiting = Promise.withResolvers<null>();
          const work = jest.fn((): Promise<null> => Promise.resolve(null));
          if (method === 'prepareSkillUninstall')
            jest.spyOn(installContext, method).mockImplementation(work);
          else
            jest
              .spyOn(installContext, method)
              .mockImplementation(() => work().then(() => undefined));
          const send = (): Promise<unknown> =>
            method === 'prepareSkillUninstall' ? prepare() : checkContext();
          const during = (
            validateCurrent: () => Promise<void>,
          ): Promise<unknown> =>
            runWithSkillRemoveAdmission(
              A,
              { parentId: 7, context: ORG, validateCurrent },
              send,
            );
          expect(
            await during(() =>
              Promise.reject(
                classifyError(new Error('moved'), 'external.state_changed'),
              ),
            ),
          ).toBe('changed');
          expect(
            await during(() => {
              clock = DEADLINE;
              return Promise.resolve();
            }),
          ).toBe('expired');
          clock = 0;
          let late: Promise<unknown> = Promise.resolve();
          work.mockReturnValueOnce(waiting.promise);
          await runWithSkillRemoveAdmission(
            A,
            { parentId: 7, context: ORG },
            () => {
              late = send();
              return Promise.resolve();
            },
          );
          waiting.resolve(null);
          expect(await late).toBe('changed');
          expect(await during(() => Promise.resolve())).toEqual(
            method === 'prepareSkillUninstall' ? null : {},
          );
        },
      );

      test('a removal under way decides which organization a skill is checked for', async () => {
        const seen: unknown[] = [];
        jest
          .spyOn(installContext, 'assertStoredSkillContext')
          .mockImplementation((_id, _project, _expired, context) => {
            seen.push(context);
            return Promise.resolve();
          });
        expect(await checkContext(OTHER_ORG)).toEqual({});
        await runWithSkillRemoveAdmission(
          A,
          { parentId: 7, context: ORG },
          async () => {
            expect(await checkContext(OTHER_ORG)).toBe('changed');
            expect(await checkContext()).toEqual({});
          },
        );
        expect(seen).toEqual([OTHER_ORG, ORG]);
      });

      test('removals of one skill run in order, and one that would wait on itself is refused', async () => {
        const log: string[] = [];
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const remove = (
          id: string,
          work: () => Promise<void> = () => Promise.resolve(),
        ): Promise<void> =>
          runWithSkillRemoveAdmission(id, {}, async () => {
            log.push(id);
            await work();
          });
        const first = remove(A, async () => {
          await expect(remove(A.toUpperCase())).rejects.toThrow('re-entrant');
          await remove('custom:app/nested');
          started.resolve();
          await release.promise;
          throw new Error('disk full');
        });
        await started.promise;
        const second = remove(A.toUpperCase());
        await remove(B, () =>
          expect(remove(A)).rejects.toThrow('occupied key'),
        );
        expect(log).toEqual([A, 'custom:app/nested', B]);
        release.resolve();
        await expect(first).rejects.toThrow('disk full');
        await second;
        expect(log.at(-1)).toBe(A.toUpperCase());
      });

      test('is recorded only from a well-formed skill receipt, without the names on it', async () => {
        const record = jest
          .spyOn(installContext, 'recordSkillRemoval')
          .mockResolvedValue(undefined);
        const binding = { accountId: 'acct-1', receipt: planOf().receipt };
        const send = (row: string): Promise<unknown> => {
          const received: unknown = JSON.parse(row);
          return ask(
            { method: 'recordSkillRemoval', params: { localId: A, binding } },
            {
              params: {
                localId: A,
                binding: { ...binding, receipt: received },
              },
            },
          );
        };
        const invalid: object[] = [
          { localResourceIds: [B] },
          { localResourceIds: null },
          { localResourceIds: [A, 1] },
          { uninstalledLocalResourceIds: {} },
          { ownerContext: { ...ORG, extra: 1 } },
          { ownerContext: { kind: 'organization', organizationId: 42 } },
          { localContentHashes: [] },
          { localContentHashes: { [A]: 42 } },
          { localResourceRoles: { [A]: 'other' } },
          { shareScope: 'public' },
          { remoteId: 42 },
          { hash: null },
          { authorizedAt: 0 },
        ];
        for (const change of invalid)
          expect([
            change,
            await send(JSON.stringify({ ...stored, ...change })),
          ]).toEqual([change, 'invalid']);
        expect(
          await send(
            JSON.stringify(stored).replace('{', '{"__proto__":{"a":1},'),
          ),
        ).toBe('invalid');
        expect(
          await send(JSON.stringify({ ...stored, family: 'plugins' })),
        ).toBe('denied');
        expect(record).not.toHaveBeenCalled();
        expect(await send(JSON.stringify(stored))).toEqual({});
        expect(record.mock.calls).toEqual([
          [{ accountId: 'acct-1', receipt: unnamed }, A],
        ]);
      });
    });

    describe('copying the origin of an installed skill', () => {
      const planCopy: Call = {
        method: 'planSkillInstallOriginCopy',
        params: { source: A, destination: B },
      };
      const change = (
        verb: 'apply' | 'undo',
        plan = planOf(),
        deadlineAtMs = DEADLINE,
      ): Promise<unknown> =>
        ask(
          { method: `${verb}SkillInstallOriginCopy`, params: { plan } },
          { deadlineAtMs },
        );
      const planned = (
        reads: AccountRead[],
        plan: unknown,
      ): Promise<unknown> => {
        const read = jest.spyOn(
          accountStore,
          'readCanopyCloudAccountWithStatus',
        );
        for (const next of reads) read.mockResolvedValueOnce(next);
        const copy: jest.SpyInstance = jest.spyOn(
          installContext,
          'planSkillInstallOriginCopy',
        );
        copy.mockResolvedValue(plan);
        return ask(planCopy);
      };
      const me = signedIn('acct-1');
      const out: AccountRead = { status: 'ok', entry: null };
      const unreadable: AccountRead = {
        status: 'error',
        error: 'decrypt failed',
      };
      const named = { ...planOf(), receipt: { ...receipt(B), ...NAMES } };

      test.each<[string, AccountRead[], unknown, unknown]>([
        ['a planned copy, without names', [me, me], named, planOf()],
        ['signed out throughout', [out, out], undefined, null],
        ['no record to copy', [me, me], undefined, null],
        ['signed out midway', [me, out], undefined, 'changed'],
        ['another account midway', [me, signedIn('b')], named, 'changed'],
        [
          'a plan for another account',
          [signedIn('b'), signedIn('b')],
          named,
          'changed',
        ],
        [
          'credentials that cannot be read',
          [unreadable],
          undefined,
          'unavailable',
        ],
        ['credentials lost midway', [me, unreadable], undefined, 'unavailable'],
        ['an account with no id', [signedIn()], undefined, 'unavailable'],
        [
          'a plan for another skill',
          [me, me],
          { ...named, destination: A },
          'invalid',
        ],
        ['a plan with extra data', [me, me], { ...named, extra: 1 }, 'invalid'],
        [
          'a plan for a plugin',
          [me, me],
          { ...named, receipt: { ...receipt(B), family: 'plugins' } },
          'denied',
        ],
      ])('%s', async (_name, reads, plan, answer) => {
        expect(await planned(reads, plan)).toEqual(answer);
      });

      test('a missing plan is not taken for "nothing to copy" while a record exists', async () => {
        await createResourceInstallReceiptsStore('acct-1', root).record(
          receipt(A),
        );
        expect(await planned([me, me], undefined)).toBe('changed');
        expect(await planned([out, out], undefined)).toBe('changed');
        jest.spyOn(lanes, 'skillResourceContextEnabled').mockReturnValue(false);
        expect(await planned([unreadable], undefined)).toBeNull();
      });

      test('undoing a copy restores the record and its names, and keeps a newer install', async () => {
        const store = createResourceInstallReceiptsStore('acct-1', root);
        await store.record({
          ...receipt(A),
          ...NAMES,
          ownerName: 'Acme',
          localResourceIds: [A, B],
          uninstalledLocalResourceIds: [B],
          localContentHashes: { [A]: HASH, [B]: HASH_2 },
          localResourceRoles: { [A]: 'primary', [B]: 'dependency' },
        });
        const before = await store.find('skills', 'r1');
        if (!before) throw new Error('expected a stored receipt');
        const plan = {
          ...planOf(),
          receipt: {
            ...planOf().receipt,
            uninstalledLocalResourceIds: [],
          },
          previous: {
            ...planOf().previous,
            localResourceIds: before.localResourceIds,
            uninstalledLocalResourceIds: before.uninstalledLocalResourceIds,
            localContentHashes: before.localContentHashes,
            localResourceRoles: before.localResourceRoles,
          },
        };
        const state = async (): Promise<unknown[]> => [
          await ask({ method: 'skillOriginBinding', params: { plan } }),
          await ask({ method: 'skillOriginSnapshot', params: { localId: B } }),
        ];
        const start = await state();
        expect(start).toEqual(['unbound', expect.stringMatching(/^\w{64}$/)]);
        expect(await change('apply', plan)).toEqual({});
        expect(await store.find('skills', 'r1')).toMatchObject({
          uninstalledLocalResourceIds: [],
          localContentHashes: { [A]: HASH, [B]: HASH },
          localResourceRoles: { [A]: 'primary', [B]: 'primary' },
          ...NAMES,
          ownerName: 'Acme',
        });
        const applied = await state();
        expect(applied[0]).toBe('ours');
        expect(applied[1]).not.toBe(start[1]);
        expect(await change('undo', plan)).toEqual({});
        expect(await store.find('skills', 'r1')).toEqual(before);
        expect(await state()).toEqual(start);

        await change('apply', plan);
        await store.record({
          ...before,
          hash: HASH_3,
          authorizedAt: '2026-12-19T01:00:00.000Z',
          localResourceIds: [A],
          uninstalledLocalResourceIds: [],
          localContentHashes: { [A]: HASH_3 },
          localResourceRoles: { [A]: 'primary' },
        });
        await change('undo', plan);
        expect(await store.find('skills', 'r1')).toMatchObject({
          hash: HASH_3,
          uninstalledLocalResourceIds: [B],
          ...NAMES,
          ownerName: 'Acme',
        });
      });

      test('changes to one record run in order, and one whose time ran out is never written', async () => {
        const log: string[] = [];
        const held = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        jest
          .spyOn(installContext, 'applySkillInstallOriginCopy')
          .mockImplementation(async (plan) => {
            log.push(`apply ${plan.receipt.remoteId}`);
            started.resolve();
            await held.promise;
            log.push('apply failed');
            throw new Error('disk full');
          });
        jest
          .spyOn(installContext, 'undoSkillInstallOriginCopy')
          .mockImplementation((plan) => {
            log.push(`undo ${plan.receipt.remoteId}`);
            return Promise.resolve();
          });
        const later = DEADLINE * 2;
        const failing = change('apply', planOf(), later);
        await started.promise;
        const expired = change('undo');
        const queued = change('undo', planOf(), later);
        expect(await change('undo', planOf('r2'))).toEqual({});
        expect(log).toEqual(['apply r1', 'undo r2']);
        clock = DEADLINE;
        held.resolve();
        expect(await Promise.all([failing, expired, queued])).toEqual([
          'failed',
          'expired',
          {},
        ]);
        expect(log.slice(2)).toEqual(['apply failed', 'undo r1']);
      });
    });

    test('risk ratings reach the background service cleaned up', async () => {
      const rate: jest.SpyInstance = jest.spyOn(risk, 'fetchRiskAssessment');
      const read = (): Promise<unknown> =>
        ask({
          method: 'fetchRiskAssessment',
          params: { source: 'org/repo', skillNames: ['ok', 'odd'] },
        });
      const rated: unknown = JSON.parse(
        '{"ok":{"level":"safe","socketAlerts":0},"odd":{"level":"high","socketAlerts":-3.5},"none":null,"__proto__":{"level":"safe","socketAlerts":1}}',
      );
      rate.mockResolvedValueOnce(rated);
      expect(await read()).toEqual({
        risks: {
          ok: { level: 'safe', socketAlerts: 0 },
          odd: { level: 'high', socketAlerts: null },
        },
      });
      rate.mockResolvedValueOnce({ ok: { level: 'unheard-of' } });
      expect(await read()).toBe('invalid');
      const getter = jest.fn((): { level: string; socketAlerts: number } => ({
        level: 'safe',
        socketAlerts: 0,
      }));
      rate.mockResolvedValueOnce(
        Object.defineProperty({}, 'ok', { enumerable: true, get: getter }),
      );
      expect(await read()).toBe('invalid');
      expect(getter).not.toHaveBeenCalled();
    });

    test('an install failure is reported with its reference and only a known reason', async () => {
      const seen: unknown[] = [];
      const occurredAt = 1_700_000_000_000;
      const retryAt = occurredAt + 60_000;
      const shown = { referenceId: 'ERR-ABCD1234', occurredAt };
      const report = jest.spyOn(failures, 'reportInstallFailure');
      const send = (
        code: 'external.rate_limited' | 'external.offline',
        extra: { retryAt?: number } = {},
      ): Promise<unknown> =>
        ask({
          method: 'reportInstallFailure',
          params: { code, source: 'skill.install', ...extra },
        });
      const answerWith = (
        code: 'external.rate_limited' | 'external.mcp_server_delete_incomplete',
      ): void => {
        report.mockImplementationOnce((error) => {
          seen.push(readErrorClassification(error));
          return {
            appError: {
              ...shown,
              kind: 'external',
              code,
              recovery: 'wait',
              retryAt,
              copy: { title: 'T', description: 'D' },
              detail: { message: 'private detail' },
            },
          };
        });
      };
      answerWith('external.rate_limited');
      expect(await send('external.rate_limited', { retryAt })).toEqual({
        appError: { ...shown, code: 'external.rate_limited', retryAt },
      });
      answerWith('external.mcp_server_delete_incomplete');
      expect(await send('external.offline')).toEqual({
        appError: { ...shown, code: 'app.unexpected' },
      });
      expect(seen).toEqual([
        { code: 'external.rate_limited', retryAt },
        { code: 'external.offline' },
      ]);
      report.mockReturnValueOnce({});
      expect(await send('external.offline')).toEqual({});
      expect(await send('external.offline', { retryAt })).toBe('invalid');
    });

    test('an install whose confirmation was lost is undone once, and only if the skill is not there', async () => {
      const undo = jest.fn(() => Promise.resolve());
      jest
        .spyOn(installContext, 'recordSharedSkillInstall')
        .mockResolvedValue(undo);
      await ask(readShared);
      const record = async (localId: string): Promise<number> => {
        requestId += 1;
        await responder.handle(
          {
            parentId: 7,
            requestId,
            deadlineAtMs: DEADLINE,
            method: 'recordSharedSkillInstall',
            params: { readId: 1, remoteId: 'remote-1', localId },
          },
          () => Promise.reject(new Error('connection lost')),
        );
        await runSkillMutation(() => Promise.resolve());
        return requestId;
      };
      const installed = getSkillDir('custom:app', 'here');
      fs.mkdirSync(installed, { recursive: true });
      fs.writeFileSync(join(installed, 'SKILL.md'), SAFE);
      const kept = await record('custom:app/here');
      expect(undo).not.toHaveBeenCalled();
      const undone = await record('custom:app/missing');
      expect(undo).toHaveBeenCalledTimes(1);
      const cancel = (recordId: number): Promise<unknown> =>
        ask({ method: 'undoSharedSkillInstall', params: { recordId } });
      expect(await cancel(undone)).toEqual({});
      expect(undo).toHaveBeenCalledTimes(1);
      expect(await cancel(kept)).toEqual({});
      expect(undo).toHaveBeenCalledTimes(2);
      expect(
        await ask({
          method: 'recordSharedSkillInstall',
          params: { readId: 1, remoteId: 'remote-2', localId: A },
        }),
      ).toBe('invalid');
    });

    test('a package is published only while its install waits, and a refusal keeps its reason', async () => {
      const folders = [{ resourceId: 'r', localName: 'demo', created: true }];
      const approve = (gateId: string): Promise<unknown> =>
        ask({ method: 'approvePackagePublish', params: { gateId, folders } });
      const seen: unknown[] = [];
      const open = gates.openPackagePublishGate((given) => {
        seen.push(given);
        return Promise.resolve();
      });
      expect(await approve(open.gateId)).toEqual({});
      expect(await approve(open.gateId)).toBe('changed');
      expect(seen).toEqual([folders]);
      for (const reason of ['changed', 'unavailable', 'failed'] as const) {
        const { gateId } = gates.openPackagePublishGate(() =>
          Promise.reject(
            new gates.PackagePublishRefusedError(reason, new Error(reason)),
          ),
        );
        expect(await approve(gateId)).toBe(reason);
      }
      const closed = gates.openPackagePublishGate(() => Promise.resolve());
      closed.close();
      expect(await approve(closed.gateId)).toBe('changed');
    });

    describe('installing the skills of a package', () => {
      const DIGEST = `pp:v1:${'g'.repeat(43)}`;
      const custom = (...parts: string[]): string =>
        join(dirname(getSkillDir('custom:app', 'x')), ...parts);
      const part = (
        id: string,
        rootName: string,
        files: Record<string, string>,
      ): Resource => {
        const cache = resolvePackageCachePath(DIGEST);
        for (const [path, text] of Object.entries(files)) {
          const file = join(
            cache,
            'materialized',
            id,
            'claude',
            rootName,
            path,
          );
          fs.mkdirSync(dirname(file), { recursive: true });
          fs.writeFileSync(file, text);
        }
        return {
          id,
          kind: 'standalone_skill',
          displayName: rootName,
          tree: {
            provider: 'claude',
            rootName,
            entries: Object.entries(files).map(([path, text]) => ({
              path,
              sha256: sha(text),
              mode: 'regular',
            })),
          },
        };
      };
      const install = (
        resources: Resource[],
        extra: Partial<
          Parameters<typeof packages.materializeSkillPackageUnlocked>[0]
        > = {},
      ): ReturnType<typeof packages.materializeSkillPackageUnlocked> =>
        packages.materializeSkillPackageUnlocked({
          packageDigest: DIGEST,
          pipelineContentHash: HASH_3,
          resources,
          primarySkill: null,
          reusableIds: null,
          requireNoPendingUninstall: false,
          verifyStoredContext: false,
          ...extra,
        });
      const undo = async (made: {
        rollbackToken: string | null;
      }): Promise<boolean> =>
        (
          await packages.rollbackMaterializedSkillPackageUnlocked(
            made.rollbackToken ?? '',
          )
        ).rolledBack;
      const FILES = { 'SKILL.md': '# Dep\n', 'sub/h.txt': 'helper\n' };

      test('copies files only once publishing is approved, and leaves nothing behind when it stops', async () => {
        const gated = part('gated', 'gated', FILES);
        const made = await install([gated], {
          beforePublish: (folders) => {
            expect(folders).toEqual([
              { resourceId: 'gated', localName: 'gated', created: true },
            ]);
            expect(fs.readdirSync(custom('gated'))).toEqual([]);
            return Promise.resolve();
          },
        });
        expect(fs.readFileSync(custom('gated', 'sub/h.txt'), 'utf8')).toBe(
          'helper\n',
        );
        expect(await undo(made)).toBe(true);
        expect(await undo(made)).toBe(false);
        expect(fs.readdirSync(custom())).toEqual([]);

        const refuse = (): Promise<never> => Promise.reject(new Error('stop'));
        await expect(
          install([gated], { beforePublish: refuse }),
        ).rejects.toThrow('stop');
        for (const allowed of [0, 3]) {
          let checks = 0;
          const copied: string[] = [];
          await expect(
            install([gated], {
              checkLive: () => {
                checks += 1;
                if (checks <= allowed) return;
                copied.push(...fs.readdirSync(custom('gated')));
                throw new Error('out of time');
              },
            }),
          ).rejects.toThrow('out of time');
          expect(copied).toEqual(allowed === 0 ? [] : ['SKILL.md']);
        }
        expect(fs.readdirSync(custom())).toEqual([]);
      });

      test('two parts with the same skill share a folder, a different skill gets its own, and all are undone together', async () => {
        const made = await install([
          part('one', 'twin', { 'SKILL.md': '# Dep\n' }),
          part('two', 'twin', FILES),
          part('three', 'twin', { 'SKILL.md': '# Other\n' }),
        ]);
        expect(made.installedSkills.map((skill) => skill.localName)).toEqual([
          'twin',
          'twin',
          'twin-2',
        ]);
        expect(made.reservedFolders.map((folder) => folder.created)).toEqual([
          true,
          false,
          true,
        ]);
        expect(fs.readdirSync(custom('twin')).sort()).toEqual([
          'SKILL.md',
          'sub',
        ]);
        expect(await undo(made)).toBe(true);
        expect(fs.readdirSync(custom())).toEqual([]);
      });

      test("keeps a person's own files in a folder it reuses, and says so", async () => {
        const files: Record<string, string> = { 'SKILL.md': '# Dep\n' };
        for (let i = 0; i < 501; i += 1) files[`f${i}.txt`] = 'package\n';
        fs.mkdirSync(custom('mine'), { recursive: true });
        fs.writeFileSync(custom('mine', 'SKILL.md'), '# Dep\n');
        for (const name of Object.keys(files).slice(1))
          fs.writeFileSync(custom('mine', name), 'local\n');
        const few = {
          'SKILL.md': '# Dep\n',
          'f0.txt': 'x\n',
          'new.txt': 'x\n',
        };
        const reusableIds = ['custom:app/mine'];
        const made = await install([part('few', 'mine', few)], { reusableIds });
        expect(made).toMatchObject({
          keptLocalFiles: ['mine/f0.txt'],
          keptLocalFilesTruncated: false,
        });
        expect(await undo(made)).toBe(true);
        const many = await install([part('many', 'mine', files)], {
          reusableIds,
        });
        expect(many.keptLocalFiles.length).toBeLessThan(501);
        expect(many.keptLocalFilesTruncated).toBe(true);
        expect(fs.readdirSync(custom('mine'))).toHaveLength(502);
        expect(fs.readFileSync(custom('mine', 'f0.txt'), 'utf8')).toBe(
          'local\n',
        );
      });

      test.each<[string, () => void]>([
        [
          'replaced by an identical one',
          (): void => {
            fs.renameSync(custom('dep'), join(root, 'old'));
            fs.cpSync(join(root, 'old'), custom('dep'), { recursive: true });
          },
        ],
        [
          'edited',
          (): void => fs.writeFileSync(custom('dep', 'sub/h.txt'), 'mine\n'),
        ],
        [
          'given a new file',
          (): void => fs.writeFileSync(custom('dep', 'n'), 'n'),
        ],
      ])('undo leaves alone a folder that was %s', async (_name, touch) => {
        const made = await install([part('dep', 'dep', FILES)]);
        touch();
        const read = (): string[] =>
          fs
            .readdirSync(custom('dep'), { recursive: true, encoding: 'utf8' })
            .sort();
        const before = read();
        expect(await undo(made)).toBe(false);
        expect(read()).toEqual(before);
      });

      test('a skill is removed only while it is exactly what was installed', async () => {
        const files = Object.entries(FILES).map(([path, text]) => ({
          path,
          sha256: sha(text),
        }));
        const remove = (name: string, signal?: AbortSignal): Promise<unknown> =>
          packages.removeMaterializedSkillFolderInStore(name, files, {
            ...(signal && { signal }),
          });
        await install([part('dep', 'dep', FILES)]);
        expect(await remove('missing')).toBe('missing');
        await expect(remove('../dep')).rejects.toThrow('Invalid skillName');
        await expect(remove('dep', AbortSignal.abort())).rejects.toThrow();
        fs.mkdirSync(custom('dep', 'mine'));
        expect(await remove('dep')).toBe('kept');
        fs.rmdirSync(custom('dep', 'mine'));
        fs.writeFileSync(custom('dep', 'SKILL.md'), '# Mine\n');
        expect(await remove('dep')).toBe('kept');
        fs.writeFileSync(custom('dep', 'SKILL.md'), FILES['SKILL.md']);
        expect(await remove('dep')).toBe('removed');
        expect(fs.readdirSync(custom())).toEqual([]);
      });

      test('nothing is written, read or removed outside the skills folder', async () => {
        const dep = part('dep', 'dep', FILES);
        const outside = join(root, 'outside');
        const skills = join(root, 'skills');
        const link = (target: string, path: string): void =>
          fs.symlinkSync(
            target,
            path,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
        const files = [{ path: 'SKILL.md', sha256: sha(FILES['SKILL.md']) }];
        fs.mkdirSync(outside);
        link(outside, skills);
        await expect(install([dep])).rejects.toThrow('symbolic link');
        expect(fs.readdirSync(outside)).toEqual([]);
        fs.rmSync(skills);

        const made = await install([dep]);
        fs.rmSync(outside, { recursive: true });
        fs.renameSync(skills, outside);
        link(outside, skills);
        expect(await undo(made)).toBe(false);
        await expect(
          packages.removeMaterializedSkillFolderInStore('dep', files),
        ).rejects.toThrow('symbolic link');
        fs.rmSync(skills);
        fs.mkdirSync(custom(), { recursive: true });
        link(join(outside, 'custom'), custom('linked'));
        expect(
          await packages.removeMaterializedSkillFolderInStore('linked', files),
        ).toBe('kept');
        fs.rmSync(custom('linked'));
        expect(
          fs.readdirSync(outside, { recursive: true, encoding: 'utf8' }),
        ).toEqual(
          expect.arrayContaining([expect.stringMatching(/SKILL\.md$/)]),
        );

        for (const bad of ['', 'pp:v1:short', 'pp:v1:../escape'])
          await expect(install([dep], { packageDigest: bad })).rejects.toThrow(
            'Invalid packageDigest',
          );
        await expect(
          install([part('up', '../up', { 'SKILL.md': 'x' })]),
        ).rejects.toThrow('Invalid rootName');
        await expect(
          install([part('up', 'up', { '../../x.md': 'x' })]),
        ).rejects.toThrow('unsafe path');
        fs.writeFileSync(
          join(
            resolvePackageCachePath(DIGEST),
            'materialized/dep/claude/dep/SKILL.md',
          ),
          'tampered',
        );
        await expect(install([dep])).rejects.toThrow('failed verification');
        expect(fs.readdirSync(custom())).toEqual([]);
      });

      test('a package is looked up where it was downloaded', async () => {
        const manifest = {
          version: 1 as const,
          pipelineContentHash: HASH,
          resources: [],
          bindings: [],
          environmentRequirements: [],
          totalFiles: 0,
          totalBytes: 0,
        };
        for (const bad of [
          '',
          'pp:v1:',
          'pp:v1:../escape',
          'pp:v1:short',
          `sha256:${'a'.repeat(43)}`,
        ])
          expect(() => pipelinePackageCacheSegments(bad)).toThrow(RangeError);
        const digest = await computePipelinePackageDigest(manifest);
        expect(
          await installPipelinePackageAtomically({
            packagesRoot: join(root, 'pipeline-packages', 'v1'),
            digest,
            manifest,
            fetchBlob: () => Promise.reject(new Error('unexpected fetch')),
          }),
        ).toBe(resolvePackageCachePath(digest));
      });
    });

    test('a skill cannot be saved from outside while another skill change is running', async () => {
      const started = Promise.withResolvers<{ detached: Promise<boolean[]> }>();
      const release = Promise.withResolvers<void>();
      const save = (skillName: string): unknown =>
        writeRawSkill({ skillName, rawSkill: SAFE });
      const next = Promise.withResolvers<void>();
      const failing = runSkillMutation(async () => {
        const detached = next.promise.then((): boolean[] => [
          skillMutationHeld(),
          skillMutationPending(),
        ]);
        started.resolve({ detached });
        await release.promise;
        save('inside');
        throw new Error('disk full');
      });
      const { detached } = await started.promise;
      expect(() => save('outside')).toThrow(
        'Another skill change is in progress',
      );
      const follower = runSkillMutation(async (): Promise<boolean[]> => {
        next.resolve();
        return detached;
      });
      release.resolve();
      await expect(failing).rejects.toThrow('disk full');
      await expect(follower).resolves.toEqual([false, true]);
      save('after');
      expect(fs.readdirSync(dirname(getSkillDir('custom:app', 'x')))).toEqual(
        expect.arrayContaining(['after', 'inside']),
      );
      expect(fs.existsSync(getSkillDir('custom:app', 'outside'))).toBe(false);
    });

    test('downloaded skills keep a folder name that is valid on each system', () => {
      const name = (platform: NodeJS.Platform | null): string =>
        storePaths.getSourceDirectoryName('github:o:r', platform);
      expect([name('win32'), name('linux'), name(null)]).toEqual([
        'github%3Ao%3Ar',
        'github:o:r',
        'github:o:r',
      ]);
    });

    test('nothing is read or written before the store knows its data folder', async () => {
      await jest.isolateModulesAsync(async () => {
        const host =
          await import('@canopy/core-runtime/node/catalog/skill-store/host');
        const paths =
          await import('@canopy/core-runtime/node/catalog/skill-store/paths');
        expect(() => paths.getSkillsRootDir()).toThrow(
          'has not bound dataDir, so nothing was read or written.',
        );
        host.configureSkillStoreHost({
          dataDir: (): string => 'first',
          skillResourceContextEnabled: (): boolean => true,
        });
        expect(() =>
          host.configureSkillStoreHost({
            platform: (): 'linux' => 'linux',
            dataDir: (): string => 'second',
          }),
        ).toThrow('already bound dataDir');
        expect(host.getDataDir()).toBe('first');
        expect(() => host.hostPlatform()).toThrow('has not bound platform');
        const env = jest.replaceProperty(process, 'env', {
          ...process.env,
          NODE_ENV: 'production',
        });
        try {
          expect(() => host.resetSkillStoreHostForTests()).toThrow(
            'Only tests can reset',
          );
          expect(host.getDataDir()).toBe('first');
          expect(host.skillResourceContextEnabled()).toBe(true);
        } finally {
          env.restore();
        }
      });
    });

    test('saving a skill fails without touching the disk when the background service is down', async () => {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../lib/daemon-skill-write-route');
        jest.doMock('../../lib/paths', () => ({
          ...jest.requireActual<object>('../../lib/paths'),
          getDataDir: (): string => root,
        }));
        jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): { isLatched: () => boolean } => ({
            isLatched: (): boolean => true,
          }),
        }));
        try {
          const route = await import('../../lib/daemon-skill-write-route');
          await expect(
            route.writeRawSkillInDaemon({ skillName: 'demo', rawSkill: SAFE }),
          ).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              code: 'core.catalog.skillsUnavailable',
            },
          });
          expect(
            await route.saveCustomSkillInDaemon({
              name: 'demo',
              description: 'Demo',
              body: 'Body',
            }),
          ).toMatchObject({ success: false });
          expect(fs.readdirSync(root)).toEqual([]);
        } finally {
          jest.dontMock('../../lib/paths');
          jest.dontMock('../../canopy-runtime/electron-daemon-health');
        }
      });
    });

    describe('checking installed skills for updates', () => {
      const RUNNING = {
        operation: 'check-updates',
        status: 'running',
        message: 'Checking installed skills for updates...',
      };
      const COMPLETE = {
        operation: 'check-updates',
        status: 'complete',
        message: 'Skill update check complete.',
        updateMap: { 'github:o:r/a': true, 'github:o:r/b': false },
      };
      const failed = (message: string): object => ({
        operation: 'check-updates',
        status: 'error',
        message,
      });
      const SKILLS = [
        { skillName: 'a', origin: 'installed', updateAvailable: true },
        { skillName: 'b', origin: 'installed', updateAvailable: false },
        { skillName: 'c', origin: 'custom', updateAvailable: false },
      ].map((skill) => ({ sourceId: 'github:o:r', ...skill }));

      async function check(
        from: 'the app starting' | 'the button',
        answer: (connection: AbortController) => Promise<object>,
      ): Promise<{ window: unknown[]; button: unknown[] }> {
        const window: unknown[] = [];
        const button: unknown[] = [];
        const finished = Promise.withResolvers<void>();
        const connection = new AbortController();
        const { signal } = connection;
        const client = {
          signal,
          manifest: { has: (): boolean => true },
          openStream: (): Promise<object> =>
            Promise.resolve({
              onFrame: (): (() => void) => () => undefined,
              close: (): void => undefined,
            }),
          instruction: (): Promise<object> => answer(connection),
        };
        const runtime: { current?: object } = {};
        const mocks: Record<string, object> = {
          '../../lib/paths': {
            ...jest.requireActual<object>('../../lib/paths'),
            getDataDir: (): string => root,
          },
          '../../lib/window-send': {
            sendToWindowDetailed: (...args: unknown[]): object => {
              window.push(args[2]);
              return { delivered: true };
            },
          },
          '../../canopy-runtime/desktop-runtime-access': {
            getDesktopCanopyRuntime: (): unknown => runtime.current,
          },
          '../../canopy-runtime/electron-daemon-health': {
            getElectronDaemonHealth: (): object => ({
              isLatched: (): boolean => false,
              setConsumerEnabled: (): void => undefined,
            }),
          },
          '../../canopy-runtime/electron-daemon-access': {
            getElectronDaemonConnections: (): object => ({
              get: (): Promise<object> => Promise.resolve({ signal, client }),
            }),
            getElectronDaemonFilesContext: (): Promise<object> =>
              Promise.resolve({
                authorityId: 'authority-1',
                canonicalDataRoot: root,
              }),
            onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
              undefined,
          },
          '../../local-only/policy': {
            allowsAutomaticCall: (id: string): boolean =>
              id === 'skills.update-check',
            runsDeferredStartupTasksImmediately: (): boolean => true,
          },
          '../../lib/realistic-startup-performance': {
            isRealisticStartupPerformanceEnabled: (): boolean => false,
            recordRealisticStartupPerformanceEvent: (event: string): void => {
              if (event === 'startup:skill-plugin-refresh:completed')
                finished.resolve();
            },
          },
          '../../observability': {
            getObservabilityService: (): object => ({
              recordAppDiagnostic: (): void => undefined,
            }),
          },
          '../../plugins/plugin-service': {
            reconcileManagedMarketplaceReceiptsAtStartup: (): object => ({
              status: 'settled',
            }),
          },
          '../../plugins/codex-staging-janitor': {
            sweepCodexMarketplaceStaging: (): Promise<void> =>
              Promise.resolve(),
          },
          '../../memory/local/import/import-job': {
            enqueueStartupLocalMemoryImportBatch: (): Promise<void> =>
              Promise.resolve(),
          },
          '../../ledger/lifecycle': {
            reconcileLedgerScopesAtStartup: (): Promise<string> =>
              Promise.resolve('incomplete'),
          },
          '../../ledger/summary-reconciliation': {},
          '../../canopy-cloud/shared-item-subscriptions': {},
          '../../lib/daemon-blueprint-catalog-route': {},
        };
        try {
          await jest.isolateModulesAsync(async () => {
            jest.dontMock('../../lib/daemon-skill-write-route');
            for (const [path, module] of Object.entries(mocks))
              jest.doMock(path, () => module);
            const route = await import('../../lib/daemon-skill-write-route');
            const { checkSkillUpdatesThroughCore } =
              await import('../../canopy-runtime/skill-catalog-dispatch');
            const { scheduleDeferredStartupBackgroundTasks } =
              await import('../../startup-background-tasks');
            const writes = route.createDaemonSkillCatalogWriteHandlers();
            runtime.current = {
              instruction: (
                name: 'core.catalog.skill.updates.check',
                params: Parameters<(typeof writes)[typeof name]>[0],
                options: Pick<CanopyHandlerContext, 'caller' | 'metadata'>,
              ): unknown =>
                writes[name](params, {
                  requestId: 'req-1',
                  signal: new AbortController().signal,
                  ...options,
                }),
              query: (): Promise<object> => Promise.resolve({ skills: SKILLS }),
            };
            try {
              if (from === 'the button') {
                await checkSkillUpdatesThroughCore((progress) => {
                  button.push(progress);
                });
                return;
              }
              const cancel = scheduleDeferredStartupBackgroundTasks(() => null);
              await finished.promise.finally(cancel);
            } finally {
              route.resetDaemonSkillWriteBridgeForTests();
            }
          });
        } finally {
          for (const path of Object.keys(mocks)) jest.dontMock(path);
        }
        return { window, button };
      }

      const checked = (): Promise<object> =>
        Promise.resolve({ updates: [], checkedCount: 2, updateCount: 1 });
      const stopped = (): Promise<object> =>
        Promise.reject(new Error('The service stopped.'));
      const cutOff = (connection: AbortController): Promise<object> =>
        new Promise((_resolve, reject) => {
          const lost = new Error('The connection closed.');
          connection.signal.addEventListener('abort', () => reject(lost), {
            once: true,
          });
          connection.abort(lost);
        });

      test.each([
        ['which installed skills have one', checked, COMPLETE],
        ['why the check failed', stopped, failed('The service stopped.')],
        [
          'that the check was cut off',
          cutOff,
          failed('The connection closed.'),
        ],
      ])(
        'as the app starts, the window hears that it runs, then %s',
        async (_end, answer, last) => {
          expect(await check('the app starting', answer)).toEqual({
            window: [RUNNING, last],
            button: [],
          });
        },
      );

      test('a check a person starts reports only to them', async () => {
        expect(await check('the button', checked)).toEqual({
          window: [],
          button: [RUNNING, COMPLETE],
        });
      });
    });

    describe('the background service', () => {
      const context = (
        caller: Partial<CanopyCallerDescriptor> = {},
      ): CanopyHandlerContext => ({
        requestId: 'req-1',
        caller: {
          principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
          dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
          clientInstanceId: 'electron-main',
          authorityId: 'authority-1',
          interfaceKind: 'desktop',
          grants: [SKILL_HOST_PEER_GRANT],
          ...caller,
        },
        metadata: { idempotencyKey: 'k-1' },
        signal: new AbortController().signal,
      });
      const untagged = { dispatchTagPrincipal: undefined };

      test('accepts skill answers only from its owner or the proven desktop app', () => {
        const owner = { principalId: CANOPY_DAEMON_OWNER_PRINCIPAL_ID };
        expect([
          isProvenSkillHostPeer(context()),
          isProvenSkillHostPeer(context({ ...owner, ...untagged })),
        ]).toEqual([true, true]);
        const refused: Partial<CanopyCallerDescriptor>[] = [
          untagged,
          { dispatchTagPrincipal: 'cli' },
          { principalId: 'desktop-window:w1' },
          { interfaceKind: 'cli' },
          { grants: [] },
        ];
        for (const caller of refused)
          expect([caller, isProvenSkillHostPeer(context(caller))]).toEqual([
            caller,
            false,
          ]);
      });

      test('sends skill questions only to an app that holds a lease', async () => {
        const channel = createSkillHostChannel();
        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: {},
            instructions: CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
            streams: CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
          },
          handlers: { queries: {}, ...channel.handlers },
        });
        const { caller } = context();
        const listen = async (lease?: {
          leaseId: string;
        }): Promise<{ frames: unknown[]; close: () => void }> => {
          const frames: unknown[] = [];
          const stream = await dispatcher.openStream(
            'core.catalog.skillHost.requests',
            {},
            {
              caller,
              ...(lease && { lease }),
              onFrame: (frame) => frames.push(frame),
            },
          );
          await new Promise((done) => setImmediate(done));
          return { frames, close: () => stream.close() };
        };
        const lease = { leaseId: 'lease-1' };
        let close = (): void => {};
        try {
          expect((await listen()).frames).toContainEqual(
            expect.objectContaining({ kind: 'end', outcome: 'error' }),
          );
          const leased = await listen(lease);
          close = leased.close;
          const answer = channel.send(
            'hasSkillInstallReceipt',
            { localId: A },
            { parentId: 7 },
          );
          await new Promise((done) => setImmediate(done));
          expect(leased.frames).toHaveLength(1);
          await dispatcher.instruction(
            'core.catalog.skillHost.respond',
            {
              reply: {
                parentId: 7,
                requestId: 1,
                method: 'hasSkillInstallReceipt',
                ok: true,
                result: true,
              },
            },
            { caller, lease },
          );
          expect(await answer).toMatchObject({ ok: true, result: true });
        } finally {
          close();
          channel.close();
        }
      });

      test("writes and removes an organization's skill copy only for the proven desktop app", async () => {
        const skillsRoot = join(root, 'skills');
        const sourceDir = (sourceId: string): string =>
          join(
            skillsRoot,
            storePaths.getSourceDirectoryName(sourceId, process.platform),
          );
        const handlers = createSkillOrgCopyHandlers({
          getSkillsRootDir: () => skillsRoot,
          getSourceDir: sourceDir,
          runSkillMutation: (work) => work(),
          writeFileAtomically: (target, data) =>
            fs.promises.writeFile(target, data),
        });
        const target = {
          organizationId: 'org_1',
          skillName: 'review-1a2b',
          _meta: { idempotencyKey: 'k-org' },
        };
        const write = async (
          caller?: Partial<CanopyCallerDescriptor>,
        ): Promise<unknown> =>
          handlers['core.catalog.skill.orgCopy.write'](
            { ...target, rawSkill: SAFE },
            context(caller),
          );
        const remove = async (
          caller?: Partial<CanopyCallerDescriptor>,
        ): Promise<unknown> =>
          handlers['core.catalog.skill.orgCopy.remove'](
            target,
            context(caller),
          );
        const denied = { payload: { kind: 'permission_denied' } };
        const file = join(sourceDir('org:org_1'), 'review-1a2b', 'SKILL.md');
        await expect(write(untagged)).rejects.toMatchObject(denied);
        expect(fs.existsSync(file)).toBe(false);
        expect(await write()).toEqual({});
        await expect(remove(untagged)).rejects.toMatchObject(denied);
        expect(fs.readFileSync(file, 'utf8')).toBe(SAFE);
        expect(await remove()).toEqual({});
        expect(fs.readdirSync(sourceDir('org:org_1'))).toEqual([]);
      });
    });
  });
}
