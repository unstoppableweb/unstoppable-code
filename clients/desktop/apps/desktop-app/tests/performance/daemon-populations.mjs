import { join } from 'node:path';
import { assessHostMeasurement } from './host-measurement.mjs';
import { summarize } from './statistics.mjs';

export const STANDALONE_POPULATIONS = Object.freeze([
  'fresh-root-cold',
  'reused-root-cold',
  'retained-warm-attach',
]);

export const POPULATION_PLAN = Object.freeze({
  standalone: Object.freeze({
    repetitions: 20,
    warmups: 1,
    exitCensorMs: 90_000,
  }),
  files: Object.freeze({
    workloads: Object.freeze(['query', 'visible']),
    launchesPerArm: 20,
    warmupLaunchesPerArm: 1,
    directories: 80,
    filesPerDirectory: 120,
    targetsPerLaunch: 10,
  }),
});

export function shortTemporaryBase(platform, fallback) {
  return platform === 'win32' ? fallback : '/tmp';
}

export function standaloneDataRoot(work, population, index) {
  return population === 'fresh-root-cold'
    ? join(work, `fresh-${index}`)
    : join(work, population);
}

export function standaloneDataRoots(
  work,
  { populations, warmups, repetitions },
) {
  const roots = new Set();
  for (const population of populations) {
    const count = population === 'fresh-root-cold' ? warmups + repetitions : 1;
    for (let index = 0; index < count; index += 1)
      roots.add(standaloneDataRoot(work, population, index));
  }
  return [...roots];
}

export function coldPreflight({ population, state, prior }) {
  return {
    freshRoot:
      typeof state?.rootPresent !== 'boolean'
        ? null
        : !state.rootPresent || (population === 'reused-root-cold' && !prior),
    descriptorPresent: state?.descriptorPresent,
    priorOwnerState: state?.ownerState,
  };
}

function sameIdentity(left, right) {
  return (
    !!left &&
    !!right &&
    ['pid', 'startIdentity', 'daemonEpoch'].every(
      (key) => left[key] !== undefined && left[key] === right[key],
    )
  );
}

export function classifyStandaloneTrial(trial) {
  if (trial.error) return { class: 'failed', reasons: [String(trial.error)] };
  const reasons = standaloneReasons(trial);
  if (reasons.length) return { class: 'rejected', reasons };
  if (trial.warmup) return { class: 'excluded', reasons: ['declared warm-up'] };
  return {
    class: trial.population === 'retained-warm-attach' ? 'warm' : 'cold',
    reasons,
  };
}

function standaloneReasons(trial) {
  const reasons = [];
  if (trial.healthState !== 'ready') reasons.push('health not ready');
  if (!Number.isFinite(trial.readyMs) || trial.readyMs < 0)
    reasons.push('ready time missing');
  if (trial.population === 'retained-warm-attach') {
    if (trial.started !== false || trial.spawns !== 0) reasons.push('spawned');
    if (!sameIdentity(trial.holderIdentity, trial.identity))
      reasons.push('daemon identity changed');
    if (!(trial.attacherPid > 0) || trial.attacherPid === trial.holderPid)
      reasons.push('not a new connection');
    return reasons;
  }
  if (!trial.warmup) reasons.push(...coldnessReasons(trial));
  if (trial.started !== true || trial.spawns !== 1)
    reasons.push('not one spawn');
  return reasons;
}

function coldnessReasons({ population, preflight }) {
  if (!preflight) return ['coldness not proven'];
  const reasons = [];
  if (preflight.descriptorPresent !== false)
    reasons.push('daemon publication present');
  const allowed =
    population === 'fresh-root-cold' ? [null, 'absent'] : ['absent'];
  if (!allowed.includes(preflight.priorOwnerState))
    reasons.push(`prior daemon ${preflight.priorOwnerState}`);
  if (typeof preflight.freshRoot !== 'boolean')
    reasons.push('root state unverifiable');
  else if (population === 'fresh-root-cold' && !preflight.freshRoot)
    reasons.push('root reused');
  else if (population === 'reused-root-cold' && preflight.freshRoot)
    reasons.push('root not reused');
  return reasons;
}

function distribution(values) {
  const { count, p50, p95, max } = summarize(values);
  return { count, p50, p95, max };
}

export function summarizeStandalone(trials) {
  return Object.fromEntries(
    STANDALONE_POPULATIONS.map((population) => {
      const own = trials.filter((trial) => trial.population === population);
      const tally = (name) => own.filter((trial) => trial.class === name);
      const admitted = own.filter((trial) =>
        ['cold', 'warm'].includes(trial.class),
      );
      return [
        population,
        {
          attempts: own.length,
          failures: tally('failed').length,
          rejected: tally('rejected').length,
          excluded: tally('excluded').length,
          censoredExits: own.filter((trial) => trial.exit?.censored).length,
          readyMs: distribution(admitted.map((trial) => trial.readyMs)),
        },
      ];
    }),
  );
}

export function assessStandaloneRun({ plan, summary }) {
  const reasons = (plan?.populations ?? [])
    .filter((population) => !(summary?.[population]?.readyMs?.count > 0))
    .map((population) => `${population}: no admitted measured sample`);
  if (!plan?.populations?.length) reasons.push('no population requested');
  return { valid: reasons.length === 0, reasons };
}

const SHA256 = /^[a-f0-9]{64}$/;

export function validateRunManifest(manifest) {
  const reasons = [];
  for (const [name, hash] of Object.entries({
    ...manifest?.artifacts,
    ...manifest?.helpers,
  }))
    if (!SHA256.test(hash ?? '')) reasons.push(`hash missing: ${name}`);
  for (const group of ['artifacts', 'helpers'])
    if (Object.keys(manifest?.[group] ?? {}).length === 0)
      reasons.push(`${group} hashes missing`);
  if (!/^[a-f0-9]{40}$/.test(manifest?.sourceSha ?? ''))
    reasons.push('source commit missing');
  if (typeof manifest?.brand !== 'string' || !manifest.brand)
    reasons.push('brand missing');
  const host = assessHostMeasurement(manifest?.host);
  if (host.status === 'unknown') reasons.push(...host.reasons);
  if (!Number.isFinite(manifest?.observerOverheadMs?.p95))
    reasons.push('observer overhead missing');
  const cadence = Object.values(manifest?.cadence ?? {});
  if (!cadence.length || !cadence.every(Number.isFinite))
    reasons.push('cadence missing');
  return { valid: reasons.length === 0, reasons, hostLoad: host.status };
}
