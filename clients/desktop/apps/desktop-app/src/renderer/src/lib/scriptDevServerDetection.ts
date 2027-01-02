import {
  normalizeScriptDevServerPatternsForRuntime,
  type NormalizedScriptDevServerPattern,
  type ScriptDevServerOpenTarget,
  type ScriptDevServerPattern,
} from '@canopy/desktop-shared/scripts';

export interface DevServerHit {
  url: string;
  displayUrl: string;
  label?: string;
  patternIndex: number;
  firstSeenAt: number;
  openTarget: ScriptDevServerOpenTarget;
  autoOpen?: boolean;
}

const MAX_DEV_SERVER_HITS = 8;

const MAX_DETECTION_LINE_LENGTH = 4096;

// eslint-disable-next-line no-control-regex -- ANSI escape stripping is the entire purpose of this regex.
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(line: string): string {
  return line.replace(ANSI_PATTERN, '');
}

interface CompiledPattern {
  regex: RegExp;
  label?: string;
  patternIndex: number;
  openTarget: ScriptDevServerOpenTarget;
  autoOpen?: boolean;
}

function compilePatterns(
  patterns: readonly NormalizedScriptDevServerPattern[],
): CompiledPattern[] {
  const compiled: CompiledPattern[] = [];
  for (let i = 0; i < patterns.length; i += 1) {
    const entry = patterns[i];
    try {
      compiled.push({
        regex: new RegExp(entry.pattern, 'g'),
        label: entry.label,
        patternIndex: i,
        openTarget: entry.openTarget,
        autoOpen: entry.autoOpen,
      });
    } catch {}
  }
  return compiled;
}

function isHttpUrl(candidate: string): { url: string } | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { url: parsed.href };
    }
    return null;
  } catch {
    return null;
  }
}

function extractCandidatesFromLine(line: string, regex: RegExp): string[] {
  regex.lastIndex = 0;
  const candidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    if (match.index === regex.lastIndex) {
      regex.lastIndex += 1;
    }

    let candidate: string | undefined;
    for (let i = 1; i < match.length; i += 1) {
      const group = match[i];
      if (typeof group === 'string' && group.length > 0) {
        candidate = group;
        break;
      }
    }
    if (candidate === undefined) {
      candidate = match[0];
    }
    if (typeof candidate === 'string' && candidate.length > 0) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

export function extractDevServerHits(args: {
  devServerPattern: ScriptDevServerPattern | undefined;
  lines: string[];
  existingHits?: DevServerHit[];
  now?: () => number;
}): DevServerHit[] {
  const { devServerPattern, lines, existingHits } = args;
  const existing = existingHits ?? [];

  const patterns = normalizeScriptDevServerPatternsForRuntime(devServerPattern);
  if (patterns.length === 0) {
    return existing;
  }
  if (lines.length === 0) {
    return existing;
  }

  const compiled = compilePatterns(patterns);
  if (compiled.length === 0) {
    return existing;
  }

  const next: DevServerHit[] = [...existing];
  const seenUrls = new Set<string>(existing.map((hit) => hit.url));
  if (next.length >= MAX_DEV_SERVER_HITS) {
    return existing;
  }

  const now = args.now ?? Date.now;
  let mutated = false;

  outer: for (const rawLine of lines) {
    const stripped = stripAnsi(rawLine);
    const truncated =
      stripped.length > MAX_DETECTION_LINE_LENGTH
        ? stripped.slice(0, MAX_DETECTION_LINE_LENGTH)
        : stripped;
    if (truncated.length === 0) {
      continue;
    }

    for (const entry of compiled) {
      const candidates = extractCandidatesFromLine(truncated, entry.regex);
      if (candidates.length === 0) {
        continue;
      }

      let producedValidUrl = false;
      for (const candidate of candidates) {
        const parsed = isHttpUrl(candidate);
        if (!parsed) {
          continue;
        }
        producedValidUrl = true;
        if (seenUrls.has(parsed.url)) {
          continue;
        }
        const hit: DevServerHit = {
          url: parsed.url,
          displayUrl: candidate,
          patternIndex: entry.patternIndex,
          firstSeenAt: now(),
          openTarget: entry.openTarget,
        };
        if (entry.label !== undefined) {
          hit.label = entry.label;
        }
        if (entry.autoOpen === true) {
          hit.autoOpen = true;
        }
        next.push(hit);
        seenUrls.add(parsed.url);
        mutated = true;
        if (next.length >= MAX_DEV_SERVER_HITS) {
          break outer;
        }
      }

      if (producedValidUrl) {
        break;
      }
    }
  }

  if (!mutated) {
    return existing;
  }
  return next;
}
