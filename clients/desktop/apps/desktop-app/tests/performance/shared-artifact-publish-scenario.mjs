// Shared artifact publish workload (CAN-8231): repeated `shared-artifacts:create`
// of one workspace HTML file against a local hosted-service fake, so a build
// that captures a poster at publish time can be compared with one that
// doesn't. It times, in the running app, each publish's renderer round trip
// (read, prepare, capture where the build does it, stage, upload, commit,
// index) and the slowest renderer-to-main ping overlapping it (the
// main-thread block the publish caused), and counts the poster uploads the
// fake received. Nothing here depends on how main publishes, so the same
// driver measures an unchanged and a changed build.
//
// The fake is the performance mock server's shared-artifacts routes
// (tests/electron/mock-server/routes/shared-artifacts.mjs), which answer the
// operations and upload routes with no added latency by default, so the
// timings are the app's own work. `--shared-artifact-latency-ms` delays every
// operation and upload by that much, as over a network, so work a build
// overlaps with requests shows (CAN-8238). `--shared-artifact-payload` picks
// what is published (CAN-8294): the default ~40 KiB HTML file, or a payload
// at the 8 MiB limit (a PDF or a PNG just under it, or a 50-page site whose
// prepared bundle is about 7 MiB), so the base64 hop between the worker and
// main is measured at its largest. A release-like pair is built against the
// performance mock origin, as every release-like run is.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { connectMockCloudAccount } from '../electron/seeders/connectMockCloudAccount.mjs';
import { PERFORMANCE_MOCK_BASE_URL } from './mock-server.mjs';
import { SHARED_ARTIFACT_PAYLOADS } from './profiles.mjs';
import {
  startMainPingRenderer,
  stopMainPingRenderer,
} from './code-review-registry-scenario.mjs';

export const SHARED_ARTIFACT_PUBLISH_SCENARIO = 'shared-artifact-publish';
/** The mock account's key; the mock keeps shared artifact state per key. */
const API_KEY = 'csk_shared_artifact_perf';
/** The key the mock mints for a production build's guest session. */
const MOCK_GUEST_API_KEY = 'csk_guest_e2e';
/** How long a production build may take to mint its guest session. */
const SIGN_IN_TIMEOUT_MS = 30_000;

const PING_GLOBAL = '__canopySharedArtifactPublishPing';
const PUBLISH_TIMEOUT_MS = 60_000;
const SAMPLE_PAUSE_MS = 400;
const PING_LEAD_MS = 100;
const PING_WINDOW_PAD_MS = 50;
const ARTIFACT_FILE = 'perf-artifact.html';

/** The publish limit, MAX_SHARED_ARTIFACT_BYTES in @canopy/protocol. */
const MAX_PUBLISH_BYTES = 8 * 1024 * 1024;
/** How far under the limit the PDF and PNG stay, for their own overhead. */
const LIMIT_MARGIN_BYTES = 64 * 1024;
const PDF_FILE = 'perf-artifact.pdf';
const IMAGE_FILE = 'perf-artifact.png';
const SITE_FOLDER = 'perf-site';
/** The site's page count: MAX_SHARED_ARTIFACT_SITE_PAGES. */
const SITE_PAGES = 50;

/**
 * A page with enough to render: headings, a table, inline SVG and styles,
 * about 40 KiB, as a typical agent-built report. `sample` changes its text,
 * so every publish prepares and captures new bytes.
 */
function artifactHtml(sample) {
  const rows = Array.from(
    { length: 120 },
    (_, index) =>
      `<tr><td>Item ${index}</td><td>${(index * 37 + sample) % 1000}</td><td>${'■'.repeat(index % 12)}</td></tr>`,
  ).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Quarterly report ${sample}</title>
<style>body{font:15px/1.5 system-ui;margin:32px;color:#222}h1{font-size:28px}table{border-collapse:collapse;width:100%}td{border-bottom:1px solid #ddd;padding:4px 8px}.card{display:inline-block;width:30%;margin:1%;padding:16px;border-radius:8px;background:#f3f5f9}</style></head>
<body><h1>Quarterly report, sample ${sample}</h1>
<div class="card"><h2>Revenue</h2><p>${1000 + sample}</p></div><div class="card"><h2>Users</h2><p>${2000 + sample}</p></div><div class="card"><h2>Churn</h2><p>${sample % 9}%</p></div>
<svg width="600" height="160" viewBox="0 0 600 160">${Array.from({ length: 24 }, (_, index) => `<rect x="${index * 25}" y="${160 - ((index * 13 + sample) % 150)}" width="18" height="${(index * 13 + sample) % 150}" fill="#4a6fd6"/>`).join('')}</svg>
<table>${rows}</table>${'<p>Notes. '.repeat(400)}</body></html>`;
}

/**
 * A one-page PDF just under the limit: a text page plus an unreferenced
 * stream of random bytes, as a large scanned or image-heavy PDF carries, so
 * every publish reads, encodes and uploads new bytes. The cross-reference
 * table is exact, so the system thumbnailer can open it for the poster.
 */
function artifactPdf(sample) {
  const text = `BT /F1 24 Tf 72 720 Td (Quarterly report ${sample}) Tj ET`;
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${text.length}>>\nstream\n${text}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ];
  const head = Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1');
  const parts = [head];
  const offsets = [];
  let length = head.byteLength;
  const push = (buffer) => {
    parts.push(buffer);
    length += buffer.byteLength;
  };
  objects.forEach((body, index) => {
    offsets.push(length);
    push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`, 'latin1'));
  });
  const paddingBytes = MAX_PUBLISH_BYTES - LIMIT_MARGIN_BYTES - length;
  offsets.push(length);
  push(Buffer.from(`6 0 obj\n<</Length ${paddingBytes}>>\nstream\n`, 'latin1'));
  push(randomBytes(paddingBytes));
  push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  const xrefAt = length;
  const xref = [
    'xref',
    `0 ${offsets.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n `),
    `trailer\n<</Size ${offsets.length + 1}/Root 1 0 R>>`,
    'startxref',
    String(xrefAt),
    '%%EOF\n',
  ].join('\n');
  push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

function pngChunk(type, data) {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/**
 * An RGB PNG of noise just under the limit (1600 × 1733), which doesn't
 * compress, so the file is as large as its pixels, as a large photo or
 * screenshot is. The offscreen render decodes and scales its poster
 * (CAN-8322).
 */
function artifactPng() {
  const width = 1600;
  const rowBytes = width * 3 + 1;
  const height = Math.floor(
    (MAX_PUBLISH_BYTES - LIMIT_MARGIN_BYTES) / rowBytes,
  );
  const pixels = randomBytes(rowBytes * height);
  // Filter type 0 (none) on every row.
  for (let row = 0; row < height; row += 1) pixels[row * rowBytes] = 0;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A small PNG logo every site page shows, so each page inlines an image. */
function siteLogoPng() {
  const width = 96;
  const rowBytes = width * 3 + 1;
  const pixels = randomBytes(rowBytes * width);
  for (let row = 0; row < width; row += 1) pixels[row * rowBytes] = 0;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(width, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * A documentation-style site at the page limit: an index and 49 pages, each
 * about 110 KiB of text with a shared stylesheet, a classic script and a
 * logo, which preparation inlines into every page. The prepared bundle is
 * about 7 MiB, under the 8 MiB limit with room for its JSON escaping.
 */
function writeArtifactSite(folder, sample) {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(path.join(folder, 'pages'), { recursive: true });
  const rule = (index) =>
    `.section-${index}{margin:${index % 7}px 0;padding:${index % 5}px;color:#${(0x202020 + index * 97).toString(16).slice(-6)}}`;
  writeFileSync(
    path.join(folder, 'style.css'),
    `body{font:15px/1.5 system-ui;margin:32px;color:#222}nav a{margin-right:8px}${Array.from({ length: 160 }, (_, index) => rule(index)).join('\n')}`,
  );
  writeFileSync(
    path.join(folder, 'app.js'),
    `document.addEventListener('DOMContentLoaded',function(){var toc=document.querySelectorAll('h2');${'/* table of contents builder */ '.repeat(100)}document.title=document.title+' ('+toc.length+')';});`,
  );
  writeFileSync(path.join(folder, 'logo.png'), siteLogoPng());
  const pageNames = Array.from(
    { length: SITE_PAGES - 1 },
    (_, index) => `pages/page-${String(index + 1).padStart(2, '0')}.html`,
  );
  const page = (title, prefix, index) => {
    const nav = pageNames
      .slice(0, 12)
      .map((name) => `<a href="${prefix}${name}">${name.slice(6, -5)}</a>`)
      .join('');
    const sections = Array.from(
      { length: 40 },
      (_, section) =>
        `<h2 class="section-${section}">Section ${section}</h2><p>${`Page ${index} of sample ${sample}, section ${section}. The quick brown fox jumps over the lazy dog. `.repeat(30)}</p>`,
    ).join('');
    return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="${prefix}style.css"><script src="${prefix}app.js"></script></head><body><img src="${prefix}logo.png" alt="Logo" width="48" height="48"><nav>${nav}</nav><h1>${title}</h1>${sections}</body></html>`;
  };
  writeFileSync(
    path.join(folder, 'index.html'),
    page(`Handbook ${sample}`, '', 0),
  );
  pageNames.forEach((name, index) => {
    writeFileSync(
      path.join(folder, name),
      page(`Handbook page ${index + 1}`, '../', index + 1),
    );
  });
}

/** Writes sample `sample` of the payload into the worktree. */
function writePayload(fixture, sample) {
  const at = (name) => path.join(fixture.worktreePath, name);
  switch (fixture.payload) {
    case 'html':
      writeFileSync(at(ARTIFACT_FILE), artifactHtml(sample));
      return;
    case 'pdf':
      writeFileSync(at(PDF_FILE), artifactPdf(sample));
      return;
    case 'image':
      writeFileSync(at(IMAGE_FILE), artifactPng());
      return;
    case 'site':
      writeArtifactSite(at(SITE_FOLDER), sample);
      return;
  }
  throw new Error(`Unknown shared artifact payload ${fixture.payload}`);
}

function payloadSource(payload, workspaceId, worktreeId) {
  const scope = { projectId: workspaceId, worktreeId };
  switch (payload) {
    case 'html':
      return { type: 'workspaceFile', ...scope, relativePath: ARTIFACT_FILE };
    case 'pdf':
      return { type: 'workspaceFile', ...scope, relativePath: PDF_FILE };
    case 'image':
      return { type: 'workspaceFile', ...scope, relativePath: IMAGE_FILE };
    case 'site':
      return { type: 'workspaceFolder', ...scope, relativePath: SITE_FOLDER };
  }
  throw new Error(
    `sharedArtifactPayload must be one of ${SHARED_ARTIFACT_PAYLOADS.join(', ')}, got ${payload}`,
  );
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer, got ${value}`);
  return value;
}

/** The mock server's counters for the scenario's key. */
async function mockCounters(apiKey) {
  const response = await fetch(
    `${PERFORMANCE_MOCK_BASE_URL}/__mock/shared-artifacts/state?key=${encodeURIComponent(apiKey)}`,
  );
  if (!response.ok)
    throw new Error(`Shared artifact mock state answered ${response.status}`);
  return (await response.json()).counters;
}

export async function prepareSharedArtifactPublish(
  userDataDir,
  config,
  { releaseLike = false, seedWorkspace, workspaceId, worktreeId } = {},
) {
  const seed = seedWorkspace(userDataDir);
  const worktreePath = seed.workspaces[0]?.worktreePath;
  if (!worktreePath) throw new Error('Shared artifact fixture has no worktree');
  const payload = config.sharedArtifactPayload ?? 'html';
  const source = payloadSource(payload, workspaceId, worktreeId);
  writePayload({ worktreePath, payload }, 0);
  const reset = await fetch(
    `${PERFORMANCE_MOCK_BASE_URL}/__mock/shared-artifacts/reset`,
    { method: 'POST' },
  );
  if (!reset.ok)
    throw new Error(`Shared artifact mock reset answered ${reset.status}`);
  return {
    releaseLike,
    worktreePath,
    samples: positiveInteger(
      config.sharedArtifactPublishSamples,
      'sharedArtifactPublishSamples',
    ),
    latencyMs: config.sharedArtifactLatencyMs ?? 0,
    payload,
    source,
  };
}

/** Runs in the renderer: one create, timed. */
async function publishInRenderer({ source, idempotencyKey }) {
  const startedAt = performance.now();
  const result = await window.api.sharedArtifacts.create({
    source,
    title: 'Quarterly report',
    audience: { scope: 'private' },
    idempotencyKey,
  });
  const endedAt = performance.now();
  return {
    ok: result.ok,
    kind: result.ok ? null : result.kind,
    code: result.ok ? null : (result.code ?? null),
    poster: result.ok
      ? result.value.latestRevision.poster !== undefined
      : false,
    roundTripMs: endedAt - startedAt,
    startedEpochMs: performance.timeOrigin + startedAt,
    endedEpochMs: performance.timeOrigin + endedAt,
  };
}

async function publishOnce(page, fixture, sample) {
  writePayload(fixture, sample);
  const result = await page.evaluate(publishInRenderer, {
    source: fixture.source,
    idempotencyKey: `perf-publish-${sample}-${randomUUID()}`,
  });
  if (!result.ok)
    throw new Error(
      `Publish ${sample} failed: ${result.kind}${result.code ? ` ${result.code}` : ''}`,
    );
  return result;
}

/**
 * Before the measured window: signs an account in and publishes once, which
 * loads the publish code, the hosted client and, where the build has it, the
 * capture path. An E2E build stays signed out, so the mock account connects
 * with the scenario's key. A production build mints the mock's guest account
 * at launch and refuses a manual key over it, so that session publishes once
 * it is signed in.
 */
export async function setupSharedArtifactPublish({ page, app, fixture }) {
  await app.waitForShell({ timeout: 60_000 });
  if (!fixture.releaseLike) await connectMockCloudAccount(page, API_KEY);
  fixture.apiKey = fixture.releaseLike ? MOCK_GUEST_API_KEY : API_KEY;
  const options = await fetch(
    `${PERFORMANCE_MOCK_BASE_URL}/__mock/shared-artifacts/options?key=${encodeURIComponent(fixture.apiKey)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ latencyMs: fixture.latencyMs }),
    },
  );
  if (!options.ok)
    throw new Error(`Shared artifact mock options answered ${options.status}`);
  const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
  for (;;) {
    try {
      fixture.warm = await publishOnce(page, fixture, 0);
      return;
    } catch (error) {
      if (
        Date.now() > deadline ||
        !String(error?.message).includes('capability_unavailable')
      )
        throw error;
      await page.waitForTimeout(500);
    }
  }
}

export async function runSharedArtifactPublish({ page, tasks, fixture }) {
  const before = await mockCounters(fixture.apiKey);
  let postersOnArtifacts = 0;
  const pingsPerPublish = [];
  for (let sample = 1; sample <= fixture.samples; sample += 1) {
    await page.evaluate(startMainPingRenderer, PING_GLOBAL);
    let published;
    let pings;
    try {
      await page.waitForTimeout(PING_LEAD_MS);
      published = await publishOnce(page, fixture, sample);
      await page.waitForTimeout(PING_WINDOW_PAD_MS);
    } finally {
      pings = await page.evaluate(stopMainPingRenderer, {
        pingGlobal: PING_GLOBAL,
        timeoutMs: PUBLISH_TIMEOUT_MS,
      });
    }
    if (pings.errors.length > 0)
      throw new Error(
        `Publish ${sample}: a main ping failed: ${pings.errors[0]}`,
      );
    if (published.poster) postersOnArtifacts += 1;
    const windowStart = published.startedEpochMs - PING_WINDOW_PAD_MS;
    const windowEnd = published.endedEpochMs + PING_WINDOW_PAD_MS;
    const overlapping = pings.samples
      .filter(
        (ping) =>
          ping.startedAt <= windowEnd &&
          ping.startedAt + ping.ms >= windowStart,
      )
      .map((ping) => ping.ms);
    if (overlapping.length === 0)
      throw new Error(`Publish ${sample}: no main ping overlapped it`);
    pingsPerPublish.push(overlapping.length);
    tasks.push({
      kind: 'shared_artifact_publish_round_trip',
      status: 'ok',
      durationMs: published.roundTripMs,
    });
    tasks.push({
      kind: 'shared_artifact_publish_main_ping_max',
      status: 'ok',
      durationMs: Math.max(...overlapping),
      pings: overlapping.length,
    });
    await page.waitForTimeout(SAMPLE_PAUSE_MS);
  }
  const after = await mockCounters(fixture.apiKey);
  return {
    sharedArtifactPublish: {
      samples: fixture.samples,
      latencyMs: fixture.latencyMs,
      payload: fixture.payload,
      warmRoundTripMs: fixture.warm?.roundTripMs ?? null,
      stages: after.stages - before.stages,
      contentUploads: after.contentUploads - before.contentUploads,
      posterStages: after.posterStages - before.posterStages,
      posterUploads: after.posterUploads - before.posterUploads,
      posterBytes: after.posterBytes - before.posterBytes,
      commits: after.commits - before.commits,
      // A poster upload per publish where the build captures one, else 0.
      postersOnArtifacts,
      pingsPerPublish,
    },
  };
}
