import assert from 'node:assert/strict';
import { markerFromText } from './control-plane.mjs';

export const CAPTURE_SNAPSHOT_VERSION = 1;

export const DEFAULT_CAPTURE_LIMITS = Object.freeze({
  maxBodyBytes: 4 * 1024 * 1024,
  maxRecords: 1000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxDiagnostics: 100,
});

export const CAPTURE_SURFACES = Object.freeze({
  anthropicMessages: 'anthropic-messages',
  anthropicCountTokens: 'anthropic-count-tokens',
  openAiResponses: 'openai-responses',
  openAiChatCompletions: 'openai-chat-completions',
  models: 'models',
});

export const EVIDENCE_GAP_REASONS = Object.freeze([
  'pending',
  'aborted',
  'body-cap',
  'total-cap',
  'encoded',
  'malformed',
  'discarded-data',
  'unresolved-delta',
]);

export const PARTIAL_PROMPT_REASONS = Object.freeze(['delta', 'prewarm']);

const LIMIT_KEYS = Object.keys(DEFAULT_CAPTURE_LIMITS);
const TRUNCATING_REASONS = ['aborted', 'body-cap', 'total-cap'];
const MAX_LABEL_CHARS = 256;
const MAX_REPORTED_RECORDS = 20;
const CANARY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,255}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function createOutboundCapture(options = {}) {
  const limits = Object.freeze(resolveLimits(options));
  const state = { current: createWindow(), nextSeq: 1, nextConnection: 1 };

  function snapshot() {
    const win = state.current;
    const records = win.records.map(projectRecord);
    const complete = records.filter((record) => record.complete).length;
    return {
      version: CAPTURE_SNAPSHOT_VERSION,
      limits: { ...limits },
      counts: {
        received: win.counts.received,
        recorded: records.length,
        dropped: win.counts.dropped,
        pending: win.counts.pending,
        complete,
        incomplete: records.length - complete,
      },
      kinds: { ...win.kinds },
      bytes: { ...win.bytes },
      overflow: { ...win.overflow },
      records,
      diagnostics: win.diagnostics.map((entry) => ({ ...entry })),
    };
  }

  const capture = Object.freeze({
    snapshot,
    reset() {
      state.current = createWindow();
    },
    assertComplete: () => assertSnapshotComplete(snapshot()),
    assertCanaryAbsent: (canaries, canaryOptions) =>
      assertSnapshotCanaryAbsent(snapshot(), canaries, canaryOptions),
    assertCanaryPresent: (canary, canaryOptions) =>
      assertSnapshotCanaryPresent(snapshot(), canary, canaryOptions),
    findCanary: (canary) => findSnapshotCanary(snapshot(), canary),
  });

  return { capture, sink: createSink(limits, state) };
}

export function assertSnapshotComplete(snapshot) {
  checkSnapshot(snapshot);
  const problems = [...droppedProblem(snapshot)];
  problems.push(
    ...listRecords(
      snapshot.records.filter((record) => record.incomplete.length > 0),
      (record) => record.incomplete.join(', '),
    ),
  );
  if (problems.length > 0) {
    assert.fail(`Outbound capture is incomplete: ${problems.join('; ')}`);
  }
  return snapshot;
}

export function assertSnapshotCanaryAbsent(snapshot, canaries, options = {}) {
  checkSnapshot(snapshot);
  const list = checkCanaries(canaries);
  const records = selectRecords(snapshot, options, ['filter']);
  const leaks = [];
  for (const canary of list) {
    for (const record of records) {
      const locations = locateCanary(record, canary);
      if (locations.length > 0) {
        leaks.push(
          `${canary} in ${describeRecord(record)} (${locations.join(', ')})`,
        );
      }
    }
  }
  const gaps = [
    ...droppedProblem(snapshot),
    ...listRecords(records.filter(hasEvidenceGap), (record) =>
      record.incomplete
        .filter((reason) => EVIDENCE_GAP_REASONS.includes(reason))
        .join(', '),
    ),
  ];
  if (leaks.length > 0) {
    const shown = leaks.slice(0, MAX_REPORTED_RECORDS);
    if (leaks.length > shown.length) {
      shown.push(`${leaks.length - shown.length} more`);
    }
    const suffix = gaps.length > 0 ? `; evidence gaps: ${gaps.join('; ')}` : '';
    assert.fail(
      `Canary reached outbound traffic: ${shown.join('; ')}${suffix}`,
    );
  }
  if (gaps.length > 0) {
    assert.fail(`Cannot prove canary absence: ${gaps.join('; ')}`);
  }
  return { canaries: list, searched: records.length };
}

export function assertSnapshotCanaryPresent(snapshot, canary, options = {}) {
  checkSnapshot(snapshot);
  checkCanary(canary);
  const records = selectRecords(snapshot, options, [
    'filter',
    'fullPrompt',
    'toolResult',
  ]);
  const fullPrompt = booleanOption(options, 'fullPrompt', true);
  const toolResult = booleanOption(options, 'toolResult', false);
  const found = [];
  for (const record of records) {
    const locations = locateCanary(record, canary);
    if (locations.length > 0) found.push({ record, locations });
  }
  const matches = found.filter(
    ({ record, locations }) =>
      (!toolResult || locations.includes('tool-result')) &&
      (!fullPrompt || (record.prompt === 'full' && record.complete)),
  );
  if (matches.length > 0) {
    return { canary, matches: matches.map(({ record }) => record.seq) };
  }
  const scope = `${toolResult ? 'a tool result in ' : ''}${
    fullPrompt ? 'a complete full prompt' : 'any record'
  }`;
  const nearMisses = listRecords(
    found.map(({ record }) => record),
    (record) => {
      const { locations } = found.find((entry) => entry.record === record);
      const partial = PARTIAL_PROMPT_REASONS.includes(record.prompt)
        ? ': not a full prompt'
        : '';
      const reasons =
        record.incomplete.length > 0
          ? `; incomplete ${record.incomplete.join(', ')}`
          : '';
      return `prompt ${record.prompt}${partial}${reasons}; at ${locations.join(', ')}`;
    },
  );
  const detail =
    nearMisses.length > 0
      ? `; found only in ${nearMisses.join('; ')}`
      : '; it does not occur in any searched record';
  assert.fail(
    `Canary ${canary} was not found in ${scope} (${records.length} records searched)${detail}`,
  );
}

export function findSnapshotCanary(snapshot, canary) {
  checkSnapshot(snapshot);
  checkCanary(canary);
  const hits = [];
  for (const record of snapshot.records) {
    const locations = locateCanary(record, canary);
    if (locations.length === 0) continue;
    hits.push({
      seq: record.seq,
      kind: record.kind,
      surface: record.surface,
      prompt: record.prompt,
      complete: record.complete,
      incomplete: [...record.incomplete],
      locations,
    });
  }
  return hits;
}

function resolveLimits(options) {
  if (options === undefined) return { ...DEFAULT_CAPTURE_LIMITS };
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new TypeError('Capture options must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (!LIMIT_KEYS.includes(key)) {
      throw new TypeError(
        `Unknown capture option "${key}". Expected ${LIMIT_KEYS.join(', ')}.`,
      );
    }
  }
  const limits = { ...DEFAULT_CAPTURE_LIMITS };
  for (const key of LIMIT_KEYS) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(
        `Capture option ${key} must be a positive safe integer; received ${String(value)}.`,
      );
    }
    limits[key] = value;
  }
  return limits;
}

function createWindow() {
  return {
    records: [],
    counts: { received: 0, dropped: 0, pending: 0 },
    kinds: { http: 0, wsUpgrade: 0, wsMessage: 0 },
    bytes: { received: 0, retained: 0, omitted: 0 },
    overflow: { bodyCapRecords: 0, totalCapRecords: 0, droppedDiagnostics: 0 },
    diagnostics: [],
    responseSeqs: new Map(),
  };
}

function createSink(limits, state) {
  function diagnose(win, seq, code, detail) {
    if (win.diagnostics.length < limits.maxDiagnostics) {
      win.diagnostics.push({ seq, code, detail });
    } else {
      win.overflow.droppedDiagnostics += 1;
    }
  }

  function admit(kindKey, fields, label) {
    const win = state.current;
    const seq = state.nextSeq;
    state.nextSeq += 1;
    win.counts.received += 1;
    win.kinds[kindKey] += 1;
    if (win.records.length >= limits.maxRecords) {
      win.counts.dropped += 1;
      diagnose(
        win,
        seq,
        'record-cap',
        `${label} was not recorded: maxRecords (${limits.maxRecords}) reached`,
      );
      return { win, seq, record: null };
    }
    const record = newRecord(seq, fields);
    win.records.push(record);
    win.counts.pending += 1;
    return { win, seq, record };
  }

  function retain(win, record, input) {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
    win.bytes.received += chunk.length;
    if (!record) {
      win.bytes.omitted += chunk.length;
      return;
    }
    record.byteLength += chunk.length;
    const bodyRoom = limits.maxBodyBytes - record.retainedBytes;
    const totalRoom = limits.maxTotalBytes - win.bytes.retained;
    const take = Math.max(0, Math.min(chunk.length, bodyRoom, totalRoom));
    if (take > 0) {
      record.chunks.push(Buffer.from(chunk.subarray(0, take)));
      record.retainedBytes += take;
      win.bytes.retained += take;
    }
    if (take === chunk.length) return;
    win.bytes.omitted += chunk.length - take;
    const reason = bodyRoom <= totalRoom ? 'body-cap' : 'total-cap';
    if (record.reasons.has(reason)) return;
    record.reasons.add(reason);
    if (reason === 'body-cap') {
      win.overflow.bodyCapRecords += 1;
    } else {
      win.overflow.totalCapRecords += 1;
    }
    const limit =
      reason === 'body-cap'
        ? `maxBodyBytes (${limits.maxBodyBytes})`
        : `maxTotalBytes (${limits.maxTotalBytes})`;
    diagnose(
      win,
      record.seq,
      reason,
      `${describeRecord(record)} exceeded ${limit}`,
    );
  }

  function finish(win, record, outcome, code) {
    if (!record || record.state !== 'pending') return;
    record.state = outcome;
    record.reasons.delete('pending');
    win.counts.pending -= 1;
    record.buffer = Buffer.concat(record.chunks, record.retainedBytes);
    record.chunks = null;
    if (outcome === 'aborted') {
      record.reasons.add('aborted');
      record.error = boundLabel(code) ?? 'aborted';
      diagnose(
        win,
        record.seq,
        'aborted',
        `${describeRecord(record)} ended after ${record.byteLength} bytes (${record.error})`,
      );
    }
    classify(win, record);
  }

  function markMalformed(win, record, code) {
    record.state = 'aborted';
    record.reasons.delete('pending');
    record.reasons.add('malformed');
    win.counts.pending -= 1;
    record.buffer = Buffer.alloc(0);
    record.chunks = null;
    record.parse = 'unavailable';
    record.error = boundLabel(code) ?? 'malformed';
    diagnose(
      win,
      record.seq,
      'malformed',
      `${describeRecord(record)} was rejected by the transport (${record.error})`,
    );
  }

  function classify(win, record) {
    if (isContentEncoded(record.contentEncoding)) {
      record.reasons.add('encoded');
      record.parse = 'encoded';
      return;
    }
    record.marker = boundLabel(markerFromText(record.buffer.toString('utf8')));
    if (TRUNCATING_REASONS.some((reason) => record.reasons.has(reason))) {
      record.parse = 'truncated';
      return;
    }
    const parsed = parseJson(record.buffer);
    record.parse = parsed.status;
    if (parsed.status !== 'ok') return;
    const shape = promptShape(record, parsed.value);
    record.prompt = shape.prompt;
    if (shape.prompt === 'prewarm') record.reasons.add('prewarm');
    if (shape.previousResponseId === null) return;
    record.reasons.add('delta');
    record.previousResponseId = shape.previousResponseId;
    record.previousSeq = win.responseSeqs.get(shape.previousResponseId) ?? null;
    if (record.previousSeq !== null) return;
    record.reasons.add('unresolved-delta');
    diagnose(
      win,
      record.seq,
      'unresolved-delta',
      `${describeRecord(record)} continues ${record.previousResponseId}, which this window did not answer`,
    );
  }

  return Object.freeze({
    beginHttp(fields) {
      const { win, seq, record } = admit(
        'http',
        { ...fields, kind: 'http' },
        `http ${fields.method ?? '?'} ${fields.path ?? '?'}`,
      );
      let settle;
      const settled = new Promise((resolve) => {
        settle = resolve;
      });
      let open = true;
      const close = (outcome, code) => {
        if (!open) return;
        open = false;
        finish(win, record, outcome, code);
        settle(outcome);
      };
      return Object.freeze({
        seq,
        recorded: record !== null,
        settled,
        push(chunk) {
          if (open) retain(win, record, chunk);
        },
        end() {
          close('done');
        },
        abort(code) {
          close('aborted', code);
        },
        setOutcome(handled, status) {
          if (!record) return;
          record.handled = handled;
          record.status = status;
        },
        noteError(code) {
          diagnose(
            win,
            seq,
            'handler-error',
            `routes/llm.mjs failed for #${seq} (${boundLabel(code) ?? 'unknown'})`,
          );
        },
      });
    },

    recordUpgrade(fields) {
      const connection = state.nextConnection;
      state.nextConnection += 1;
      const { win, seq, record } = admit(
        'wsUpgrade',
        { ...fields, kind: 'ws-upgrade', connection },
        `ws-upgrade ${fields.method ?? '?'} ${fields.path ?? '?'}`,
      );
      if (record) {
        record.upgrade = 'pending';
        finish(win, record, 'done');
      }
      let decided = false;
      return Object.freeze({
        seq,
        connection,
        accept() {
          if (decided) return;
          decided = true;
          if (record) record.upgrade = 'accepted';
        },
        reject(discardedBytes = 0) {
          if (decided) return;
          decided = true;
          if (record) record.upgrade = 'rejected';
          if (discardedBytes <= 0) return;
          win.bytes.received += discardedBytes;
          win.bytes.omitted += discardedBytes;
          if (!record) return;
          record.byteLength += discardedBytes;
          record.parse = 'unavailable';
          record.reasons.add('discarded-data');
          diagnose(
            win,
            seq,
            'discarded-data',
            `${describeRecord(record)} was rejected with ${discardedBytes} bytes of data`,
          );
        },
      });
    },

    recordMessage({ connection, frame, binary, data, surface = null }) {
      const { win, seq, record } = admit(
        'wsMessage',
        { kind: 'ws-message', connection, frame, binary, surface },
        `ws-message connection ${connection} frame ${frame}`,
      );
      retain(win, record, data);
      finish(win, record, 'done');
      return Object.freeze({
        seq,
        recorded: record !== null,
        setReply(reply, responseId) {
          if (!record) return;
          record.reply = reply;
          if (typeof responseId !== 'string' || responseId === '') return;
          record.responseId = boundLabel(responseId);
          win.responseSeqs.set(record.responseId, seq);
        },
        noteError(code) {
          diagnose(
            win,
            seq,
            'handler-error',
            `scripted Responses reply failed for #${seq} (${boundLabel(code) ?? 'unknown'})`,
          );
        },
      });
    },

    recordMessageError({ connection, frame, code, surface = null }) {
      const { win, record } = admit(
        'wsMessage',
        { kind: 'ws-message', connection, frame, surface },
        `ws-message connection ${connection} frame ${frame}`,
      );
      if (record) markMalformed(win, record, code);
    },

    recordMalformedRequest({ code }) {
      const { win, record } = admit(
        'http',
        { kind: 'http' },
        `malformed http request (${boundLabel(code) ?? 'unknown'})`,
      );
      if (record) markMalformed(win, record, code);
    },
  });
}

function newRecord(seq, fields) {
  return {
    seq,
    kind: fields.kind,
    surface: typeof fields.surface === 'string' ? fields.surface : null,
    method: typeof fields.method === 'string' ? fields.method : null,
    path: typeof fields.path === 'string' ? fields.path : null,
    queryKeys: Array.isArray(fields.queryKeys)
      ? fields.queryKeys.filter((key) => typeof key === 'string')
      : [],
    contentEncoding:
      typeof fields.contentEncoding === 'string'
        ? fields.contentEncoding
        : null,
    connection: Number.isSafeInteger(fields.connection)
      ? fields.connection
      : null,
    frame: Number.isSafeInteger(fields.frame) ? fields.frame : null,
    binary: typeof fields.binary === 'boolean' ? fields.binary : null,
    state: 'pending',
    byteLength: 0,
    retainedBytes: 0,
    chunks: [],
    buffer: null,
    parse: 'pending',
    prompt: 'none',
    previousResponseId: null,
    previousSeq: null,
    responseId: null,
    marker: null,
    handled: null,
    status: null,
    upgrade: null,
    reply: null,
    error: null,
    reasons: new Set(['pending']),
  };
}

function projectRecord(record) {
  const bytes =
    record.buffer ?? Buffer.concat(record.chunks, record.retainedBytes);
  const incomplete = [...record.reasons].sort();
  return {
    seq: record.seq,
    kind: record.kind,
    surface: record.surface,
    method: record.method,
    path: record.path,
    queryKeys: [...record.queryKeys],
    contentEncoding: record.contentEncoding,
    connection: record.connection,
    frame: record.frame,
    binary: record.binary,
    state: record.state,
    byteLength: record.byteLength,
    retainedBytes: record.retainedBytes,
    rawBase64: bytes.toString('base64'),
    parse: record.parse,
    ...(record.parse === 'ok' ? { json: JSON.parse(utf8.decode(bytes)) } : {}),
    prompt: record.prompt,
    previousResponseId: record.previousResponseId,
    previousSeq: record.previousSeq,
    responseId: record.responseId,
    marker: record.marker,
    handled: record.handled,
    status: record.status,
    upgrade: record.upgrade,
    reply: record.reply,
    error: record.error,
    complete: incomplete.length === 0,
    incomplete,
  };
}

function parseJson(buffer) {
  let text;
  try {
    text = utf8.decode(buffer);
  } catch {
    return { status: 'invalid' };
  }
  if (text.trim() === '') return { status: 'empty' };
  try {
    return { status: 'ok', value: JSON.parse(text) };
  } catch {
    return { status: 'invalid' };
  }
}

function promptShape(record, body) {
  const none = { prompt: 'none', previousResponseId: null };
  if (!isPlainObject(body)) return none;
  if (record.kind === 'ws-message') {
    return body.type === 'response.create' ? responsesShape(body) : none;
  }
  if (record.kind !== 'http') return none;
  switch (record.surface) {
    case CAPTURE_SURFACES.openAiResponses:
      return responsesShape(body);
    case CAPTURE_SURFACES.anthropicMessages:
    case CAPTURE_SURFACES.openAiChatCompletions:
      return {
        prompt: Array.isArray(body.messages) ? 'full' : 'none',
        previousResponseId: null,
      };
    default:
      return none;
  }
}

function responsesShape(body) {
  const previous = body.previous_response_id;
  const previousResponseId =
    previous === undefined || previous === null || previous === ''
      ? null
      : boundLabel(
          typeof previous === 'string' ? previous : JSON.stringify(previous),
        );
  if (body.generate === false) return { prompt: 'prewarm', previousResponseId };
  if (previousResponseId !== null)
    return { prompt: 'delta', previousResponseId };
  const hasInput = typeof body.input === 'string' || Array.isArray(body.input);
  return { prompt: hasInput ? 'full' : 'none', previousResponseId: null };
}

function checkSnapshot(snapshot) {
  if (
    !isPlainObject(snapshot) ||
    snapshot.version !== CAPTURE_SNAPSHOT_VERSION ||
    !Array.isArray(snapshot.records) ||
    !isPlainObject(snapshot.counts) ||
    !isPlainObject(snapshot.limits)
  ) {
    throw new TypeError(
      `Expected an outbound capture snapshot (version ${CAPTURE_SNAPSHOT_VERSION}).`,
    );
  }
}

function checkCanary(canary) {
  if (typeof canary !== 'string' || !CANARY_PATTERN.test(canary)) {
    throw new TypeError(
      `Canaries must be 8-256 characters of [A-Za-z0-9_.:-] starting with a letter or digit; received ${JSON.stringify(canary)}.`,
    );
  }
}

function checkCanaries(canaries) {
  const list = typeof canaries === 'string' ? [canaries] : canaries;
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError(
      'Expected a canary string or a non-empty array of them.',
    );
  }
  list.forEach(checkCanary);
  return [...list];
}

function selectRecords(snapshot, options, allowedKeys) {
  if (!isPlainObject(options)) {
    throw new TypeError('Canary options must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (!allowedKeys.includes(key)) {
      throw new TypeError(
        `Unknown canary option "${key}". Expected ${allowedKeys.join(', ')}.`,
      );
    }
  }
  const { filter } = options;
  if (filter === undefined) return snapshot.records;
  if (typeof filter !== 'function') {
    throw new TypeError('Canary option filter must be a function of a record.');
  }
  return snapshot.records.filter((record) => filter(record));
}

function booleanOption(options, key, fallback) {
  const value = options[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new TypeError(`Canary option ${key} must be a boolean.`);
  }
  return value;
}

function locateCanary(record, canary) {
  const locations = [];
  if (typeof record.path === 'string' && record.path.includes(canary)) {
    locations.push('path');
  }
  if (Buffer.from(record.rawBase64, 'base64').includes(canary, 0, 'utf8')) {
    locations.push('raw');
  }
  if (record.parse === 'ok') {
    const { anywhere, inToolResult } = searchJson(record.json, canary);
    if (anywhere) locations.push('json');
    if (inToolResult) locations.push('tool-result');
  }
  return locations;
}

function searchJson(value, canary) {
  let anywhere = false;
  let inToolResult = false;
  const stack = [{ node: value, inside: false }];
  while (stack.length > 0 && !(anywhere && inToolResult)) {
    const { node, inside } = stack.pop();
    if (typeof node === 'string') {
      if (node.includes(canary)) {
        anywhere = true;
        inToolResult ||= inside;
      }
      continue;
    }
    if (node === null || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) stack.push({ node: child, inside });
      continue;
    }
    const within = inside || isToolResult(node);
    for (const [key, child] of Object.entries(node)) {
      if (key.includes(canary)) {
        anywhere = true;
        inToolResult ||= within;
      }
      stack.push({ node: child, inside: within });
    }
  }
  return { anywhere, inToolResult };
}

function isToolResult(node) {
  if (node.role === 'tool') return true;
  return (
    typeof node.type === 'string' &&
    (node.type.endsWith('tool_result') || node.type.endsWith('_output'))
  );
}

function hasEvidenceGap(record) {
  return record.incomplete.some((reason) =>
    EVIDENCE_GAP_REASONS.includes(reason),
  );
}

function droppedProblem(snapshot) {
  if (!(snapshot.counts.dropped > 0)) return [];
  return [
    `${snapshot.counts.dropped} of ${snapshot.counts.received} received items were not recorded (maxRecords ${snapshot.limits.maxRecords})`,
  ];
}

function listRecords(records, detail) {
  const lines = records
    .slice(0, MAX_REPORTED_RECORDS)
    .map((record) => `${describeRecord(record)} [${detail(record)}]`);
  if (records.length > MAX_REPORTED_RECORDS) {
    lines.push(`${records.length - MAX_REPORTED_RECORDS} more records`);
  }
  return lines;
}

function describeRecord(record) {
  if (record.kind === 'ws-message') {
    return `#${record.seq} ws-message connection ${record.connection} frame ${record.frame}`;
  }
  return `#${record.seq} ${record.kind} ${record.method ?? '?'} ${record.path ?? '?'}`;
}

function isContentEncoded(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== 'identity';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundLabel(value) {
  if (typeof value !== 'string') return null;
  return value.length > MAX_LABEL_CHARS
    ? value.slice(0, MAX_LABEL_CHARS)
    : value;
}
