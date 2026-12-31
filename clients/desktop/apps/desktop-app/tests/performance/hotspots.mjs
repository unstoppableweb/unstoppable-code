import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';

const IGNORED_FUNCTIONS = new Set([
  '(idle)',
  '(program)',
  '(garbage collector)',
  '(root)',
]);
const ATTRIBUTED_RUNTIME_FUNCTIONS = new Set([
  // Native child_process implementation.
  'spawn',
  // node:sqlite StatementSync / DatabaseSync native implementations. Their
  // generic names otherwise hide the store or analysis phase that issued the
  // synchronous operation in Code Graph utility workers.
  'all',
  'exec',
  'get',
  'prepare',
  'run',
]);
const MAX_ATTRIBUTED_APPLICATION_DEPTH = 6;

function insideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function insideCanonicalRoot(root, candidate) {
  try {
    return insideRoot(realpathSync(root), realpathSync(candidate));
  } catch {
    return false;
  }
}

function generatedFilePath(url, generatedOutputRoot) {
  try {
    if (url.toLowerCase().startsWith('app-renderer:')) {
      if (!generatedOutputRoot) return null;
      const origin = 'app-renderer://bundle';
      if (!url.toLowerCase().startsWith(`${origin}/`)) return null;
      const parsed = new URL(url);
      if (
        parsed.protocol !== 'app-renderer:' ||
        parsed.hostname !== 'bundle' ||
        parsed.port ||
        parsed.username ||
        parsed.password
      )
        return null;
      const rawPath = url.slice(origin.length).split(/[?#]/)[0];
      if (parsed.pathname !== rawPath) return null;
      const segments = rawPath.slice(1).split('/').map(decodeURIComponent);
      if (
        segments.length > 16 ||
        segments.some(
          (segment) => !/^[A-Za-z0-9_][A-Za-z0-9._~@+-]*$/.test(segment),
        )
      )
        return null;
      const outputRoot = realpathSync(generatedOutputRoot);
      const rendererRoot = realpathSync(path.join(outputRoot, 'renderer'));
      if (!insideRoot(outputRoot, rendererRoot)) return null;
      const generatedPath = realpathSync(path.join(rendererRoot, ...segments));
      return insideRoot(rendererRoot, generatedPath) ? generatedPath : null;
    }
    if (url.startsWith('file:')) return fileURLToPath(url.split(/[?#]/)[0]);
  } catch {
    return null;
  }
  return path.isAbsolute(url) ? url : null;
}

function isRejectedGeneratedFrame(url, generatedOutputRoot) {
  const generatedPath = generatedFilePath(url, generatedOutputRoot);
  if (url.toLowerCase().startsWith('app-renderer:')) {
    return generatedPath === null;
  }
  if (!generatedOutputRoot || !generatedPath) return false;

  const outputRoot = path.resolve(generatedOutputRoot);
  const candidate = path.resolve(generatedPath);
  const inNamespace = (root, target) =>
    target === root || insideRoot(root, target);
  let generatedCandidate = inNamespace(outputRoot, candidate);
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(outputRoot);
  } catch {
    return generatedCandidate;
  }
  generatedCandidate ||= inNamespace(canonicalRoot, candidate);
  let canonicalCandidate;
  try {
    canonicalCandidate = realpathSync(candidate);
  } catch {
    return generatedCandidate;
  }
  generatedCandidate ||= inNamespace(canonicalRoot, canonicalCandidate);
  return generatedCandidate && !insideRoot(canonicalRoot, canonicalCandidate);
}

function generatedFileRelativePath(generatedPath, generatedOutputRoot) {
  if (generatedOutputRoot) {
    try {
      const outputRoot = realpathSync(generatedOutputRoot);
      const canonicalPath = realpathSync(generatedPath);
      if (!insideRoot(outputRoot, canonicalPath)) return null;
      const rendererDir = path.join(outputRoot, 'renderer');
      const canonicalRenderer = existsSync(rendererDir)
        ? realpathSync(rendererDir)
        : null;
      const rendererRoot =
        canonicalRenderer && insideRoot(outputRoot, canonicalRenderer)
          ? canonicalRenderer
          : rendererDir;
      return path.relative(rendererRoot, canonicalPath).replaceAll('\\', '/');
    } catch {
      return null;
    }
  }
  const normalizedPath = generatedPath.replaceAll('\\', '/');
  const rendererMarker = '/out-e2e/renderer/';
  const rendererIndex = normalizedPath.lastIndexOf(rendererMarker);
  if (rendererIndex !== -1) {
    return normalizedPath.slice(rendererIndex + rendererMarker.length);
  }
  const outMarker = '/out-e2e/';
  const outIndex = normalizedPath.lastIndexOf(outMarker);
  return outIndex === -1
    ? null
    : `../${normalizedPath.slice(outIndex + outMarker.length)}`;
}

function createSourceMapper(mapFiles, generatedOutputRoot, mapLookups) {
  const cache = new Map();
  return (frame) => {
    const generatedPath = generatedFilePath(
      frame.url ?? '',
      generatedOutputRoot,
    );
    if (!generatedPath || generatedPath.endsWith('.jsc')) return null;
    const directMapPath = `${generatedPath}.map`;
    const mapPath = existsSync(directMapPath)
      ? directMapPath
      : path.join(
          path.dirname(generatedPath),
          `${path.basename(generatedPath).replace(/^_/, '')}.map`,
        );
    if (!mapLookups.has(generatedPath)) mapLookups.set(generatedPath, mapPath);
    if (frame.url.toLowerCase().startsWith('app-renderer:')) {
      try {
        if (
          !insideRoot(
            realpathSync(path.join(generatedOutputRoot, 'renderer')),
            realpathSync(mapPath),
          )
        ) {
          mapLookups.set(generatedPath, null);
          return null;
        }
      } catch {
        if (!mapFiles.has(mapPath)) {
          mapFiles.set(mapPath, existsSync(mapPath) ? 'unreadable' : 'missing');
        }
        return null;
      }
    }
    if (!cache.has(mapPath)) {
      if (!existsSync(mapPath)) {
        cache.set(mapPath, null);
        mapFiles.set(mapPath, 'missing');
      } else {
        try {
          cache.set(
            mapPath,
            new TraceMap(
              JSON.parse(readFileSync(mapPath, 'utf8')),
              pathToFileURL(mapPath).href,
            ),
          );
          mapFiles.set(mapPath, 'available');
        } catch {
          cache.set(mapPath, null);
          mapFiles.set(mapPath, 'unreadable');
        }
      }
    }
    const map = cache.get(mapPath);
    if (!map) return null;
    let original;
    let source;
    try {
      original = originalPositionFor(map, {
        line: Math.max(1, (frame.lineNumber ?? 0) + 1),
        column: Math.max(0, frame.columnNumber ?? 0),
      });
      source = original.source?.startsWith('file:')
        ? fileURLToPath(original.source)
        : original.source;
    } catch {
      cache.set(mapPath, null);
      mapFiles.set(mapPath, 'unreadable');
      return null;
    }
    if (!source) return null;
    return {
      functionName: original.name || frame.functionName || '(anonymous)',
      url: source,
      line: original.line,
      column: original.column === null ? null : original.column + 1,
      mapped: true,
      sourceMapPath: mapPath,
    };
  };
}

function normalizeFrame(frame, sourceMapper, generatedOutputRoot) {
  const rejectedGenerated = isRejectedGeneratedFrame(
    frame.url ?? '',
    generatedOutputRoot,
  );
  const mapped = rejectedGenerated ? null : sourceMapper?.(frame);
  if (mapped) return mapped;
  return {
    functionName: frame.functionName || '(anonymous)',
    url: frame.url || '(native or anonymous)',
    line: Number.isInteger(frame.lineNumber) ? frame.lineNumber + 1 : null,
    column: Number.isInteger(frame.columnNumber)
      ? frame.columnNumber + 1
      : null,
    mapped: false,
    rejectedGenerated,
  };
}

function classifyFrame(frame, generatedOutputRoot) {
  const location = frame.url.replaceAll('\\', '/');
  if (
    location.includes('/node_modules/') ||
    /\/vendor-[^/]+\.js/.test(location)
  ) {
    return 'dependency';
  }
  if (frame.rejectedGenerated) return 'runtime';
  const generatedPath = generatedFilePath(frame.url, generatedOutputRoot);
  if (
    !frame.mapped &&
    (generatedOutputRoot
      ? generatedPath && insideCanonicalRoot(generatedOutputRoot, generatedPath)
      : location.includes('/out-e2e/'))
  ) {
    return 'application-unmapped';
  }
  if (
    location.includes('/apps/') ||
    location.includes('/packages/') ||
    location.includes('/.cache/brand/')
  ) {
    return 'application';
  }
  return 'runtime';
}

function hotspotKey(frame) {
  return [
    frame.functionName,
    frame.url,
    frame.line ?? '',
    frame.column ?? '',
    frame.category,
    frame.mapped,
  ].join('\u0000');
}

function buildParentIds(profile) {
  const parentIds = new Map();
  for (const node of profile.nodes ?? []) {
    for (const childId of node.children ?? []) {
      if (!parentIds.has(childId)) parentIds.set(childId, node.id);
    }
  }
  return parentIds;
}

function summarizeRuntimeCallerPaths({
  profile,
  normalizedNodes,
  sampledUs,
  limit,
}) {
  const parentIds = buildParentIds(profile);
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const runtimeTotals = new Map();
  const byPath = new Map();

  for (let index = 0; index < samples.length; index += 1) {
    const sampledNodeId = samples[index];
    const sampledFrame = normalizedNodes.get(sampledNodeId);
    if (
      !sampledFrame ||
      !ATTRIBUTED_RUNTIME_FUNCTIONS.has(sampledFrame.functionName) ||
      sampledFrame.category !== 'runtime'
    ) {
      continue;
    }

    const selfUs = Math.max(0, deltas[index] ?? 0);
    runtimeTotals.set(
      sampledFrame.functionName,
      (runtimeTotals.get(sampledFrame.functionName) ?? 0) + selfUs,
    );

    const applicationPath = [];
    const seenFrames = new Set();
    let ancestorId = parentIds.get(sampledNodeId);
    while (
      ancestorId !== undefined &&
      applicationPath.length < MAX_ATTRIBUTED_APPLICATION_DEPTH
    ) {
      const ancestor = normalizedNodes.get(ancestorId);
      if (!ancestor) break;
      if (ancestor.category === 'application') {
        const key = hotspotKey(ancestor);
        if (!seenFrames.has(key)) {
          applicationPath.push(ancestor);
          seenFrames.add(key);
        }
      }
      ancestorId = parentIds.get(ancestorId);
    }

    const pathKey = applicationPath.map(hotspotKey).join('\u0001');
    const key = `${sampledFrame.functionName}\u0000${pathKey}`;
    const current = byPath.get(key) ?? {
      runtimeFunction: sampledFrame.functionName,
      applicationPath,
      selfUs: 0,
      sampleCount: 0,
    };
    current.selfUs += selfUs;
    current.sampleCount += 1;
    byPath.set(key, current);
  }

  return [...byPath.values()]
    .sort((left, right) => right.selfUs - left.selfUs)
    .slice(0, limit)
    .map((entry) => {
      const runtimeUs = runtimeTotals.get(entry.runtimeFunction) ?? 0;
      return {
        runtimeFunction: entry.runtimeFunction,
        selfMs: entry.selfUs / 1_000,
        profilePercent: sampledUs === 0 ? 0 : (entry.selfUs / sampledUs) * 100,
        runtimePercent: runtimeUs === 0 ? 0 : (entry.selfUs / runtimeUs) * 100,
        sampleCount: entry.sampleCount,
        applicationPath: entry.applicationPath.map((frame) => ({
          functionName: frame.functionName,
          url: frame.url,
          line: frame.line,
          column: frame.column,
          mapped: frame.mapped,
          category: frame.category,
        })),
      };
    });
}

export function summarizeCpuProfile(
  profile,
  {
    processName,
    limit = 20,
    samplingIntervalUs = null,
    generatedOutputRoot = null,
  },
) {
  const mapFiles = new Map();
  const mapLookups = new Map();
  const sourceMapper = createSourceMapper(
    mapFiles,
    generatedOutputRoot,
    mapLookups,
  );
  const normalizedNodes = new Map(
    (profile.nodes ?? []).map((node) => [
      node.id,
      normalizeFrame(node.callFrame, sourceMapper, generatedOutputRoot),
    ]),
  );
  // A later lookup can invalidate a map used by an earlier node. Settle all
  // map states before any frame contributes attribution or caller ancestry.
  for (const node of profile.nodes ?? []) {
    const tentative = normalizedNodes.get(node.id);
    const frame =
      tentative.sourceMapPath &&
      mapFiles.get(tentative.sourceMapPath) === 'unreadable'
        ? normalizeFrame(node.callFrame, null, generatedOutputRoot)
        : tentative;
    normalizedNodes.set(node.id, {
      ...frame,
      category: classifyFrame(frame, generatedOutputRoot),
    });
  }
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const byFrame = new Map();
  let sampledUs = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const frame = normalizedNodes.get(samples[index]);
    if (!frame) continue;
    const selfUs = Math.max(0, deltas[index] ?? 0);
    sampledUs += selfUs;
    const key = hotspotKey(frame);
    const current = byFrame.get(key) ?? {
      ...frame,
      selfUs: 0,
      sampleCount: 0,
    };
    current.selfUs += selfUs;
    current.sampleCount += 1;
    byFrame.set(key, current);
  }

  const toPublic = (entry) => ({
    functionName: entry.functionName,
    url: entry.url,
    line: entry.line,
    column: entry.column,
    mapped: entry.mapped,
    category: entry.category,
    selfMs: entry.selfUs / 1_000,
    selfPercent: sampledUs === 0 ? 0 : (entry.selfUs / sampledUs) * 100,
    sampleCount: entry.sampleCount,
  });
  const ranked = [...byFrame.values()]
    .filter((entry) => !IGNORED_FUNCTIONS.has(entry.functionName))
    .sort((left, right) => right.selfUs - left.selfUs);
  const application = ranked.filter(
    (entry) => entry.category === 'application',
  );
  const generated = ranked.filter(
    (entry) => entry.category === 'application-unmapped',
  );
  const applicationUs = application.reduce(
    (total, entry) => total + entry.selfUs,
    0,
  );
  const generatedUs = generated.reduce(
    (total, entry) => total + entry.selfUs,
    0,
  );
  const negativeDeltas = deltas.filter((delta) => delta < 0);
  const mapIssues = new Map();
  for (const [generatedPath, mapPath] of mapLookups) {
    const status = mapPath === null ? 'unreadable' : mapFiles.get(mapPath);
    if (status !== 'missing' && status !== 'unreadable') continue;
    const file = generatedFileRelativePath(generatedPath, generatedOutputRoot);
    if (file && !file.split('/').includes('node_modules'))
      mapIssues.set(file, status);
  }
  const generatedSourceMaps = [...mapIssues]
    .map(([file, status]) => ({ file, status }))
    .sort((left, right) =>
      left.file < right.file ? -1 : left.file > right.file ? 1 : 0,
    );

  return {
    process: processName,
    sampleCount: samples.length,
    negativeDeltaCount: negativeDeltas.length,
    negativeDeltaTotalMs:
      negativeDeltas.reduce((total, delta) => total + delta, 0) / 1_000,
    samplingIntervalUs,
    durationMs:
      Number.isFinite(profile.endTime) && Number.isFinite(profile.startTime)
        ? (profile.endTime - profile.startTime) / 1_000
        : null,
    sampledMs: sampledUs / 1_000,
    applicationSelfMs: applicationUs / 1_000,
    applicationSelfPercent:
      sampledUs === 0 ? 0 : (applicationUs / sampledUs) * 100,
    sourceMappedFrames: ranked.filter((entry) => entry.mapped).length,
    sourceMapFiles: Object.fromEntries(
      ['available', 'missing', 'unreadable'].map((status) => [
        status,
        [...mapFiles.values()].filter((value) => value === status).length,
      ]),
    ),
    generatedUnmappedFrames: generated.length,
    generatedUnmappedSelfMs: generatedUs / 1_000,
    generatedUnmappedSelfPercent:
      sampledUs === 0 ? 0 : (generatedUs / sampledUs) * 100,
    topApplication: application.slice(0, limit).map(toPublic),
    topGenerated: generated.slice(0, limit).map(toPublic),
    topOverall: ranked.slice(0, limit).map(toPublic),
    runtimeCallerPaths: summarizeRuntimeCallerPaths({
      profile,
      normalizedNodes,
      sampledUs,
      limit,
    }),
    generatedSourceMaps,
  };
}

function markdownTable(entries) {
  if (entries.length === 0) return '_No sampled frames in this category._';
  return [
    '| Self | Function | Location | Category |',
    '| ---: | --- | --- | --- |',
    ...entries.map((entry) => {
      const location = `${entry.url}${entry.line ? `:${entry.line}` : ''}`;
      return `| ${entry.selfMs.toFixed(1)} ms (${entry.selfPercent.toFixed(1)}%) | \`${entry.functionName.replaceAll('|', '\\|')}\` | \`${location.replaceAll('|', '\\|')}\` | ${entry.category} |`;
    }),
  ].join('\n');
}

function runtimeCallerTable(entries) {
  if (entries.length === 0) {
    return '_No attributed native/runtime caller paths were sampled._';
  }
  return [
    '| Runtime self | Runtime | Nearest application ancestry |',
    '| ---: | --- | --- |',
    ...entries.map((entry) => {
      const ancestry =
        entry.applicationPath.length === 0
          ? '(no mapped application ancestor)'
          : entry.applicationPath
              .map((frame) => {
                const location = `${frame.url}${frame.line ? `:${frame.line}` : ''}`;
                return `\`${frame.functionName.replaceAll('|', '\\|')}\` (\`${location.replaceAll('|', '\\|')}\`)`;
              })
              .join(' ← ');
      return `| ${entry.selfMs.toFixed(1)} ms (${entry.runtimePercent.toFixed(1)}% of \`${entry.runtimeFunction}\`) | \`${entry.runtimeFunction}\` | ${ancestry} |`;
    }),
  ].join('\n');
}

function renderBenchmarkSignal(context) {
  if (!context) return [];
  const violations = context.responsiveness?.violations ?? [];
  const lines = [
    '',
    '## Clean benchmark signal',
    '',
    `Clean-pass verdict: **${context.status ?? 'unknown'}**.`,
  ];
  if (violations.length > 0) {
    lines.push(
      '',
      '| Failed metric | Observed | Ceiling |',
      '| --- | ---: | ---: |',
      ...violations.map((entry) => {
        const unit = entry.unit === 'count' ? '' : ` ${entry.unit ?? 'ms'}`;
        return `| \`${entry.metric}\` | ${entry.value.toFixed(1)}${unit} | ${entry.budgetMs}${unit} |`;
      }),
    );
  } else {
    lines.push(
      '',
      'No absolute responsiveness ceiling failed; this replay was requested explicitly or by a relative comparison.',
    );
  }
  const rendererFailure = violations.some((entry) =>
    entry.metric.startsWith('renderer.'),
  );
  const ipcFailure = violations.some((entry) =>
    entry.metric.startsWith('ipc.'),
  );
  if (rendererFailure || ipcFailure) {
    const direction = [
      rendererFailure ? 'renderer scheduling/rendering' : null,
      ipcFailure ? 'main/IPC scheduling' : null,
    ]
      .filter(Boolean)
      .join(' and ');
    lines.push(
      '',
      `Initial direction from the clean signal: inspect **${direction}** first, then use the simultaneous trace to verify causality.`,
    );
  }
  return lines;
}

export function renderHotspotMarkdown({
  scenarioName,
  summaries,
  benchmarkContext,
  cpuProfiles,
}) {
  const sections = [
    `# Performance triage: ${scenarioName}`,
    '',
    'This is a diagnostic replay. Profiler overhead means its timings must not replace the clean benchmark result.',
    ...renderBenchmarkSignal(benchmarkContext),
  ];
  if (cpuProfiles) {
    for (const [processName, capture] of Object.entries(cpuProfiles)) {
      sections.push(
        '',
        `${processName}: profiler started ${capture.profilerStarted}, profile received ${capture.profileReceived}, ${capture.sampleCount ?? 'unavailable'} samples.`,
      );
    }
  }
  for (const summary of summaries) {
    sections.push(
      '',
      `## ${summary.process}`,
      '',
      `The received profile contains ${summary.sampleCount} samples at ${summary.samplingIntervalUs ?? 'unknown'} µs intervals.`,
      '',
      `Shares use ${summary.sampledMs.toFixed(1)} ms of positive-clamped sampled time. These shares are not CPU utilization.`,
      '',
      `Negative time deltas: ${summary.negativeDeltaCount}, totaling ${summary.negativeDeltaTotalMs.toFixed(3)} ms.`,
      '',
      `Source-mapped sampled frames: ${summary.sourceMappedFrames}. Application source-path self time: ${summary.applicationSelfMs.toFixed(1)} ms (${summary.applicationSelfPercent.toFixed(1)}%).`,
      '',
      `Generated-unmapped application frames: ${summary.generatedUnmappedFrames}, with ${summary.generatedUnmappedSelfMs.toFixed(1)} ms self time (${summary.generatedUnmappedSelfPercent.toFixed(1)}%).`,
      '',
      `Matching source map files: ${summary.sourceMapFiles.available} available, ${summary.sourceMapFiles.missing} missing, ${summary.sourceMapFiles.unreadable} unreadable.`,
      ...(summary.sourceMapFiles.available === 0
        ? [
            '',
            'No matching source maps are available. Unmapped application work can still consume sampled time.',
          ]
        : []),
      '',
      '### Application hot paths',
      '',
      markdownTable(summary.topApplication.slice(0, 15)),
      '',
      '### Generated or unmapped hot paths',
      '',
      markdownTable((summary.topGenerated ?? []).slice(0, 15)),
      '',
      '### Overall hot paths',
      '',
      markdownTable(summary.topOverall.slice(0, 15)),
      '',
      '### Native/runtime caller paths',
      '',
      runtimeCallerTable((summary.runtimeCallerPaths ?? []).slice(0, 15)),
    );
  }
  sections.push(
    '',
    '## How to use these artifacts',
    '',
    '- Start with application frames consuming a material share of renderer CPU when timer/frame/input latency failed.',
    '- Start with main-process frames when renderer-to-main heartbeat latency failed or background work is active.',
    '- If neither profile has a dominant application frame, inspect `electron-trace.json` around the `canopy-perf:*` workload/task marks for IPC waits, rendering/layout, child/utility work, or OS scheduling. CPU sampling cannot explain blocked I/O by itself.',
    '- Open the `.cpuprofile` files in Chromium DevTools Performance and the trace in Perfetto or a compatible Chromium trace viewer. Keep the adjacent build source maps available.',
    '',
  );
  return sections.join('\n');
}
