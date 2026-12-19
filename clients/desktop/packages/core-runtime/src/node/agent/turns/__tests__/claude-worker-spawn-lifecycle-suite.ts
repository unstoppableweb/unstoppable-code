import { AsyncResource } from 'node:async_hooks';
import { WORKER_TERMINAL_LOST_SIGNAL as LOST } from '@canopy/protocol/canopy-core';
import { TerminalHostRequestError } from '../../../terminal/host/supervisor';
import {
  ClaudeWorkerDisposeReentryError as ReErr,
  ClaudeWorkerSpawnConfirmedNoTerminalError as NoPty,
  ClaudeWorkerSpawnLifecycle as LC,
  type ClaudeWorkerDisposeResult as DisposeRes,
  type ClaudeWorkerSpawnLifecyclePorts as FullPorts,
} from '../../claude-worker-runner/spawn-lifecycle';
const BAD = { terminalExitConfirmed: false, runtimeDirRemoved: false };
const OK = { terminalExitConfirmed: true, runtimeDirRemoved: true };
const PART = { terminalExitConfirmed: true, runtimeDirRemoved: false };
type Ports = Partial<FullPorts>;
type Spawned = Awaited<ReturnType<FullPorts['spawn']>>;
type OnA = (lc: LC, s: AbortSignal) => void;
const boom = (): never => {
  throw new Error('boom');
};
const ok = (): Promise<void> => Promise.resolve();
const errP = (): Promise<void> => Promise.reject(new Error('f'));
interface H {
  lc: LC;
  n: { s: number; rel: number; rm: number; aux: number };
  res: (v: Spawned) => void;
  rej: (e: unknown) => void;
  exit: (s?: string) => void;
}
function make(p: Ports = {}, onA?: OnA, f = [0, 0]): H {
  let res!: (v: Spawned) => void;
  let rej!: (e: unknown) => void;
  const gate = new Promise<Spawned>((a, b) => void ((res = a), (rej = b)));
  let onExit!: Parameters<FullPorts['spawn']>[1];
  const n = { s: 0, rel: 0, rm: 0, aux: 0 };
  const base: FullPorts = {
    spawn: (s, cb) => {
      n.s += 1;
      onExit = cb;
      s.addEventListener('abort', () => onA?.(lc, s));
      return gate;
    },
    release: () => ((n.rel += 1), f[0]-- > 0 ? errP() : ok()),
    removeRuntimeDir: () => ((n.rm += 1), f[1]-- > 0 ? errP() : ok()),
    onDisposeAuxResources: () => void (n.aux += 1),
  };
  const lc = new LC({ ...base, ...p });
  const exit = (s = 'SIGKILL'): void => onExit({ exitCode: null, signal: s });
  return { lc, n, res, rej, exit };
}
type RR = { h: H; d: DisposeRes };
async function rejRun(err: unknown, p: Ports = {}, c = true): Promise<RR> {
  let aborted = false;
  const h = make(p, () => void (aborted = true));
  const [sP, cP] = [h.lc.start(), c ? h.lc.cancel() : undefined];
  await ok();
  if (c) expect([aborted, h.n.rm]).toEqual([true, 0]);
  h.rej(err);
  const s = await sP;
  expect(s.status).toBe(c ? 'cancelled' : 'failed');
  const fb = { terminalId: undefined, ...BAD };
  return { h, d: cP ? await cP : s.status === 'started' ? fb : s.dispose };
}
async function runLifecycleSuite(): Promise<void> {
  const okEnd = { terminalId: undefined, ...OK };
  expect((await rejRun(new NoPty('no pty'))).d).toEqual(okEnd);
  const clsOk: Ports = { classifySpawnError: () => 'no_terminal' };
  expect((await rejRun(new Error('m'), clsOk)).d).toEqual(okEnd);
  const u = new TerminalHostRequestError({ code: 'unavailable', message: 'l' });
  for (const err of [new Error('u'), u]) {
    const { h, d } = await rejRun(err);
    h.exit(LOST);
    h.lc.markTerminalExited();
    expect([d, await h.lc.dispose(), h.n.rm]).toMatchObject([BAD, BAD, 0]);
    h.exit();
    expect(await h.lc.dispose()).toMatchObject(OK);
  }
  const l = make();
  const lP = l.lc.start();
  l.exit(LOST);
  l.rej(new NoPty('cleaned'));
  expect(await lP).toMatchObject({ status: 'failed', dispose: OK });
  for (const cancel of [true, false]) {
    let calls = 0;
    const cls = (): 'no_terminal' => (++calls, boom());
    const p: Ports = { classifySpawnError: cls, onExit: boom };
    const { h, d } = await rejRun(new Error('s'), p, cancel);
    expect([calls, h.n.aux, h.n.rm, d]).toMatchObject([1, 1, 0, BAD]);
    expect(() => h.exit()).not.toThrow();
    expect(await h.lc.dispose()).toMatchObject(OK);
  }
  const bad = new AbortController().signal;
  Object.defineProperty(bad, 'aborted', { get: boom });
  const bOut = await make().lc.start(bad);
  expect(bOut).toMatchObject({ status: 'failed', dispose: OK });
  const recv: FullPorts & { tag: string; aux: number } = {
    tag: 'ok',
    aux: 0,
    spawn: () => Promise.reject(new Error('f')),
    release: ok,
    removeRuntimeDir: ok,
    classifySpawnError() {
      return this.tag === 'ok' ? 'no_terminal' : 'unconfirmed';
    },
    onDisposeAuxResources() {
      this.aux += 1;
    },
  };
  const ro = await new LC(recv).start();
  expect([ro, recv.aux]).toMatchObject([{ status: 'failed', dispose: OK }, 1]);
  const sup = new AbortController();
  sup.signal.addEventListener('abort', (e) => e.stopImmediatePropagation());
  let why: unknown;
  const sh = make({}, (_l, s) => ((why = s.reason), sh.rej(new NoPty('a'))));
  const r = new Error('sup');
  const sp = sh.lc.start(sup.signal);
  sup.abort(r);
  expect(await sp).toMatchObject({ status: 'cancelled', dispose: OK });
  expect(why).toBe(r);
  const ext = new AsyncResource('ext');
  const errs: unknown[] = [];
  let delayed: Promise<DisposeRes> | undefined;
  let re: Promise<unknown> | undefined;
  let unsub = 0;
  const push = (e: unknown): void => void errs.push(e);
  const cap = (p: Promise<unknown>): Promise<void> => p.then(ok, push);
  const aux = async (): Promise<void> => {
    await cap(h.lc.dispose());
    const run = (done: () => void): void =>
      void ext.runInAsyncScope(() => void cap(h.lc.dispose()).finally(done));
    await new Promise<void>(run);
    setTimeout(() => void (delayed = h.lc.dispose()), 0);
  };
  const onA: OnA = (lc) => void (re = lc.dispose());
  const h = make({ onDisposeAuxResources: aux }, onA, [1, 1]);
  h.lc.markTerminalExited();
  const sP = h.lc.start();
  h.lc.markTerminalExited();
  const cP = h.lc.cancel();
  expect([h.lc.isTerminalExited, re === cP]).toEqual([false, true]);
  h.res({ terminalId: 't1', unsubscribeExit: () => void ++unsub });
  const [s, c, r2] = await Promise.all([sP, cP, re]);
  expect([s.status, r2 === c]).toEqual(['cancelled', true]);
  expect([c, c.releaseError instanceof Error]).toMatchObject([BAD, true]);
  expect(errs.map((e) => e instanceof ReErr)).toEqual([true, true]);
  await new Promise((res) => setTimeout(res, 15));
  const d1 = await (delayed ?? Promise.reject(new Error('missing retry')));
  expect([d1, d1.removeError instanceof Error]).toMatchObject([PART, true]);
  expect(await h.lc.dispose()).toEqual({ terminalId: 't1', ...OK });
  expect([unsub, h.n.rel, h.n.rm]).toEqual([1, 2, 2]);
  const i = make();
  expect((await i.lc.dispose()).runtimeDirRemoved).toBe(true);
  expect([(await i.lc.start()).status, i.n.s]).toEqual(['cancelled', 0]);
  const unh: unknown[] = [];
  const onU = (e: unknown): void => void unh.push(e);
  process.on('unhandledRejection', onU);
  try {
    let rv = false;
    const onE = (): Promise<void> => a.lc.dispose().then(ok);
    const a = make({ release: () => Promise.resolve(a.exit()), onExit: onE });
    function unsub(this: Spawned): Promise<void> {
      rv = this === u;
      return errP();
    }
    const u: Spawned = { terminalId: 't2', unsubscribeExit: unsub };
    const aS = a.lc.start();
    a.res(u);
    await aS;
    expect(await a.lc.dispose()).toEqual({ terminalId: 't2', ...OK });
    await new Promise((res) => setTimeout(res, 10));
    expect([rv, unh]).toEqual([true, []]);
  } finally {
    process.off('unhandledRejection', onU);
  }
  let an = 0;
  const axF = (): Promise<void> => (++an < 2 ? boom() : an < 3 ? errP() : ok());
  const ax = make({ onDisposeAuxResources: axF });
  const go = (): Promise<DisposeRes> => ax.lc.dispose();
  expect(await go()).toEqual({ ...okEnd, auxDisposeError: new Error('boom') });
  expect(await go()).toEqual({ ...okEnd, auxDisposeError: new Error('f') });
  expect([await go(), await go(), an, ax.n.rm]).toEqual([okEnd, okEnd, 3, 1]);
}
export function registerClaudeWorkerSpawnLifecycleSuite(): void {
  describe('CAN-9909 B4 FU-SBP4b: ClaudeWorkerSpawnLifecycle', () => {
    it('enforces lifecycle invariants and re-entry guard', runLifecycleSuite);
  });
}
