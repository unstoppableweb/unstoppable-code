import { mayUpdateMockScenarios } from './control-token.mjs';

export const DEFAULT_SCENARIO = Object.freeze({});

const scenarios = new Map();

const scenarioActivity = new Map();

const scenarioBarriers = new Map();

const stepAttempts = new Map();

const requestObservations = new Map();

const inferenceJournals = new Map();

const INFERENCE_JOURNAL_STRING_FIELDS = [
  'transport',
  'route',
  'model',
  'tag',
  'helper',
];

const OBSERVATION_STRING_FIELDS = [
  'model',
  'transport',
  'route',
  'stepId',
  'tag',
  'errorClass',
];

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function scenarioKey(key) {
  return typeof key === 'string' ? key : '';
}

function discardScenarioRuntime(key) {
  const barriers = scenarioBarriers.get(key);
  if (barriers) {
    for (const barrier of barriers.values()) {
      for (const waiter of barrier.waiters) {
        clearTimeout(waiter.timeout);
        waiter.reject(
          codedError(
            'mock_scenario_reset',
            `Mock scenario ${JSON.stringify(key)} was reset while waiting for a barrier.`,
          ),
        );
      }
      barrier.waiters.clear();
    }
  }
  scenarioBarriers.delete(key);
  stepAttempts.delete(key);
  requestObservations.delete(key);
  scenarioActivity.delete(key);
}

function getBarrierMap(key) {
  let barriers = scenarioBarriers.get(key);
  if (!barriers) {
    barriers = new Map();
    scenarioBarriers.set(key, barriers);
  }
  return barriers;
}

function getOrCreateBarrier(key, name) {
  const barriers = getBarrierMap(key);
  let barrier = barriers.get(name);
  if (!barrier) {
    barrier = { released: false, waiters: new Set() };
    barriers.set(name, barrier);
  }
  return barrier;
}

function releaseBarrier(key, name) {
  const barrier = getOrCreateBarrier(key, name);
  if (barrier.released) {
    return;
  }
  barrier.released = true;
  for (const waiter of barrier.waiters) {
    clearTimeout(waiter.timeout);
    waiter.resolve();
  }
  barrier.waiters.clear();
}

function getBarrierSnapshots(key) {
  const barriers = scenarioBarriers.get(key);
  if (!barriers) {
    return [];
  }
  return [...barriers.entries()].map(([name, barrier]) => ({
    name,
    waiting: barrier.waiters.size,
    released: barrier.released,
  }));
}

export const FIXTURE_CREDENTIAL_LABELS = new Set([
  'initial',
  'replacement',
  'fault',
  'gateway-initial',
  'gateway-rotated',
]);

function fixtureAuthenticationFields(input) {
  if (!Object.hasOwn(input, 'fixtureCredentialLabel')) return {};
  return {
    fixtureCredentialLabel: FIXTURE_CREDENTIAL_LABELS.has(
      input.fixtureCredentialLabel,
    )
      ? input.fixtureCredentialLabel
      : null,
    brokerAuthenticated: input.brokerAuthenticated === true,
  };
}

function snapshotObservation(observation) {
  const snapshot = {
    index: observation.index,
    ...fixtureAuthenticationFields(observation),
  };
  for (const field of OBSERVATION_STRING_FIELDS) {
    if (typeof observation[field] === 'string') {
      snapshot[field] = observation[field];
    }
  }
  if (Number.isSafeInteger(observation.attempt) && observation.attempt > 0) {
    snapshot.attempt = observation.attempt;
  }
  snapshot.toolNames = Array.isArray(observation.toolNames)
    ? observation.toolNames.filter((value) => typeof value === 'string')
    : [];
  snapshot.toolResultIds = Array.isArray(observation.toolResultIds)
    ? observation.toolResultIds.filter((value) => typeof value === 'string')
    : [];
  if (observation.body !== undefined)
    snapshot.body = structuredClone(observation.body);
  return snapshot;
}

function getRequestSnapshots(key) {
  return (requestObservations.get(key) ?? []).map(snapshotObservation);
}

export function registerScenario(key, scenario) {
  if (!key) {
    return;
  }
  discardScenarioRuntime(key);
  scenarios.set(key, scenario ?? {});
}

export function getScenario(key) {
  if (!key) {
    return DEFAULT_SCENARIO;
  }
  return scenarios.get(key) ?? DEFAULT_SCENARIO;
}

export function recordScenarioActivity(key, field) {
  if (!key || !field) {
    return;
  }
  const activity = scenarioActivity.get(key) ?? {};
  activity[field] = (activity[field] ?? 0) + 1;
  scenarioActivity.set(key, activity);
}

export function recordStreamResponse(key, final) {
  const activity = scenarioActivity.get(key) ?? {};
  const now = process.hrtime.bigint().toString();
  activity.streamStartNs ??= now;
  if (final) activity.streamEndNs ??= now;
  scenarioActivity.set(key, activity);
}

export function getScenarioActivity(key) {
  if (!key) {
    return {};
  }
  return { ...(scenarioActivity.get(key) ?? {}) };
}

export function clearScenario(key) {
  if (!key) {
    return false;
  }
  discardScenarioRuntime(key);
  return scenarios.delete(key);
}

export function resetAll() {
  for (const key of scenarioBarriers.keys()) {
    discardScenarioRuntime(key);
  }
  scenarios.clear();
  scenarioActivity.clear();
  scenarioBarriers.clear();
  stepAttempts.clear();
  requestObservations.clear();
  inferenceJournals.clear();
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function openInferenceJournal(name, ownerPid) {
  for (const [other, journal] of inferenceJournals) {
    if (other === name) continue;
    if (processAlive(journal.ownerPid)) return other;
    inferenceJournals.delete(other);
  }
  inferenceJournals.set(name, { ownerPid, entries: [] });
  return undefined;
}

export function closeInferenceJournal(name) {
  return inferenceJournals.delete(name);
}

export function getInferenceJournal(name) {
  return inferenceJournals.get(name)?.entries.map((entry) => ({ ...entry }));
}

export function recordInferenceJournalEntry(fields) {
  if (inferenceJournals.size === 0) return;
  const input = fields && typeof fields === 'object' ? fields : {};
  const entry = {
    ...fixtureAuthenticationFields({
      fixtureCredentialLabel: input.fixtureCredentialLabel,
      brokerAuthenticated: input.brokerAuthenticated,
    }),
  };
  for (const field of INFERENCE_JOURNAL_STRING_FIELDS) {
    entry[field] = typeof input[field] === 'string' ? input[field] : null;
  }
  for (const { entries } of inferenceJournals.values())
    entries.push({ index: entries.length, ...entry });
}

export function resolveStepAttempt(key, step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return { step };
  }
  if (!Object.hasOwn(step, 'attempts')) {
    return { step };
  }

  const { attempts } = step;
  if (
    !Array.isArray(attempts) ||
    attempts.length === 0 ||
    attempts.some(
      (alternative) =>
        !alternative ||
        typeof alternative !== 'object' ||
        Array.isArray(alternative),
    ) ||
    typeof step.stepId !== 'string' ||
    !step.stepId.trim()
  ) {
    throw codedError(
      'mock_invalid_step',
      'A step with attempts must have a nonempty stepId and a nonempty array of object alternatives.',
    );
  }

  const keyForStep = scenarioKey(key);
  let scenarioAttempts = stepAttempts.get(keyForStep);
  if (!scenarioAttempts) {
    scenarioAttempts = new Map();
    stepAttempts.set(keyForStep, scenarioAttempts);
  }

  const count = (scenarioAttempts.get(step.stepId) ?? 0) + 1;
  scenarioAttempts.set(step.stepId, count);
  const attempt = Math.min(count, attempts.length);
  const { attempts: _ignored, ...baseFields } = step;
  return {
    step: { ...baseFields, ...attempts[attempt - 1] },
    attempt,
  };
}

export function waitForBarrier(key, name, timeoutMs = 30000) {
  if (
    typeof key !== 'string' ||
    !key.trim() ||
    typeof name !== 'string' ||
    !name.trim() ||
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 0
  ) {
    return Promise.reject(
      codedError(
        'mock_invalid_barrier',
        'A barrier requires nonempty key and name strings and a nonnegative timeout.',
      ),
    );
  }

  const keyForBarrier = scenarioKey(key);
  const barrier = getOrCreateBarrier(keyForBarrier, name);
  if (barrier.released) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timeout: undefined };
    barrier.waiters.add(waiter);
    waiter.timeout = setTimeout(() => {
      if (barrier.waiters.delete(waiter)) {
        reject(
          codedError(
            'mock_barrier_timeout',
            `Timed out waiting for mock barrier ${JSON.stringify(name)}.`,
          ),
        );
      }
    }, timeoutMs);
  });
}

export function recordRequest(key, fields = {}) {
  const keyForRequest = scenarioKey(key);
  const observations = requestObservations.get(keyForRequest) ?? [];
  const input = fields && typeof fields === 'object' ? fields : {};
  const observation = {
    index: observations.length,
    ...fixtureAuthenticationFields(input),
  };

  for (const field of OBSERVATION_STRING_FIELDS) {
    if (typeof input[field] === 'string') {
      observation[field] = input[field];
    }
  }
  if (Number.isSafeInteger(input.attempt) && input.attempt > 0) {
    observation.attempt = input.attempt;
  }
  observation.toolNames = Array.isArray(input.toolNames)
    ? input.toolNames.filter((value) => typeof value === 'string')
    : [];
  observation.toolResultIds = Array.isArray(input.toolResultIds)
    ? input.toolResultIds.filter((value) => typeof value === 'string')
    : [];

  observations.push(observation);
  requestObservations.set(keyForRequest, observations);
  return observation;
}

export function keyFromBearer(request) {
  const authorization = request.headers?.authorization ?? '';
  const match = /^(?:Bearer|token)\s+(.+)$/i.exec(authorization.trim());
  return match ? match[1].trim() : undefined;
}

export function keyFromApiKey(request, options = {}) {
  const { header, query, url } = options;

  if (header) {
    const raw = request.headers?.[header.toLowerCase()];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value) {
      return value.trim();
    }
  }

  if (query && url) {
    const value = url.searchParams.get(query);
    if (value) {
      return value.trim();
    }
  }

  return undefined;
}

export function markerFromText(text) {
  if (typeof text !== 'string') {
    return undefined;
  }
  const match = /\[(Canopy-C[A-Za-z0-9_-]+)\]/.exec(text);
  return match ? match[1] : undefined;
}

const jsonRequestBodies = new WeakMap();

export function readJsonBody(request) {
  const existing = jsonRequestBodies.get(request);
  if (existing) return existing;
  const body = new Promise((resolve) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      if (!raw.trim()) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(undefined);
      }
    });
    request.on('error', () => resolve(undefined));
  });
  jsonRequestBodies.set(request, body);
  return body;
}

function jsonResponse(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function changesScenarios(method, pathname) {
  return method === 'POST'
    ? pathname === '/__mock/reset' || pathname === '/__mock/state'
    : method === 'DELETE' && pathname.startsWith('/__mock/state/');
}

export async function handleControlPlaneRequest(request, response, url) {
  const { pathname } = url;
  if (!pathname.startsWith('/__mock/')) {
    return false;
  }

  const method = request.method;

  if (changesScenarios(method, pathname) && !mayUpdateMockScenarios(request)) {
    request.resume();
    jsonResponse(response, 403, { error: 'Missing or wrong mock token.' });
    return true;
  }

  if (method === 'POST' && pathname === '/__mock/reset') {
    resetAll();
    jsonResponse(response, 200, { ok: true });
    return true;
  }

  if (method === 'POST' && pathname === '/__mock/state') {
    const body = await readJsonBody(request);
    if (!body || typeof body.key !== 'string' || !body.key) {
      jsonResponse(response, 400, {
        error: 'Expected JSON body { key: string, scenario?: object }.',
      });
      return true;
    }
    registerScenario(body.key, body.scenario ?? {});
    jsonResponse(response, 200, { ok: true, key: body.key });
    return true;
  }

  if (method === 'POST' && pathname === '/__mock/barrier') {
    const body = await readJsonBody(request);
    if (
      !body ||
      typeof body.key !== 'string' ||
      !body.key.trim() ||
      typeof body.name !== 'string' ||
      !body.name.trim()
    ) {
      jsonResponse(response, 400, {
        error:
          'Expected JSON body { key: nonempty string, name: nonempty string }.',
      });
      return true;
    }
    releaseBarrier(body.key, body.name);
    jsonResponse(response, 200, { ok: true, key: body.key, name: body.name });
    return true;
  }

  if (method === 'GET' && pathname === '/__mock/barrier') {
    const key = url.searchParams.get('key');
    if (!key || !key.trim()) {
      jsonResponse(response, 400, {
        error: 'Expected query parameter key with a nonempty string.',
      });
      return true;
    }
    jsonResponse(response, 200, { barriers: getBarrierSnapshots(key) });
    return true;
  }

  if (method === 'GET' && pathname === '/__mock/requests') {
    const key = url.searchParams.get('key');
    if (!key || !key.trim()) {
      jsonResponse(response, 400, {
        error: 'Expected query parameter key with a nonempty string.',
      });
      return true;
    }
    jsonResponse(response, 200, { requests: getRequestSnapshots(key) });
    return true;
  }

  if (pathname === '/__mock/inference-journal') {
    const body = method === 'POST' ? await readJsonBody(request) : undefined;
    const name = method === 'POST' ? body?.name : url.searchParams.get('name');
    if (typeof name !== 'string' || !name.trim()) {
      jsonResponse(response, 400, {
        error: 'Expected a nonempty journal name.',
      });
      return true;
    }
    if (method === 'POST') {
      const ownerPid = body?.ownerPid;
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
        jsonResponse(response, 400, {
          error: 'Expected a positive integer ownerPid.',
        });
        return true;
      }
      const refusedBy = openInferenceJournal(name, ownerPid);
      if (refusedBy !== undefined)
        jsonResponse(response, 409, {
          error: `Inference journal ${JSON.stringify(refusedBy)} is open: journal specs must run alone against this mock server.`,
        });
      else jsonResponse(response, 200, { ok: true, name });
      return true;
    }
    if (method === 'DELETE') {
      jsonResponse(response, 200, {
        ok: true,
        closed: closeInferenceJournal(name),
      });
      return true;
    }
    if (method === 'GET') {
      const requests = getInferenceJournal(name);
      if (!requests)
        jsonResponse(response, 404, {
          error: `Inference journal ${JSON.stringify(name)} is not open.`,
        });
      else jsonResponse(response, 200, { requests });
      return true;
    }
  }

  const stateMatch = /^\/__mock\/state\/(.+)$/.exec(pathname);
  if (stateMatch) {
    const key = decodeURIComponent(stateMatch[1]);

    if (method === 'GET') {
      jsonResponse(response, 200, { key, scenario: getScenario(key) });
      return true;
    }

    if (method === 'DELETE') {
      const cleared = clearScenario(key);
      jsonResponse(response, 200, { ok: true, cleared });
      return true;
    }
  }

  const activityMatch = /^\/__mock\/activity\/(.+)$/.exec(pathname);
  if (activityMatch && method === 'GET') {
    const key = decodeURIComponent(activityMatch[1]);
    jsonResponse(response, 200, {
      key,
      activity: getScenarioActivity(key),
    });
    return true;
  }

  jsonResponse(response, 404, {
    error: `Unhandled control-plane route: ${method} ${pathname}`,
  });
  return true;
}
