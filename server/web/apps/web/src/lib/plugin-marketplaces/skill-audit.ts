export interface SkillAuditResult {
  level: 'unknown' | 'safe' | 'low' | 'medium' | 'high' | 'critical';
  socketAlerts: number | null;
}

type SkillAuditResults = Record<string, SkillAuditResult>;

const RISK_LEVELS: SkillAuditResult['level'][] = [
  'unknown',
  'safe',
  'low',
  'medium',
  'high',
  'critical',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function riskLevel(value: unknown): SkillAuditResult['level'] {
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.toLowerCase();
  return RISK_LEVELS.find((level) => level === normalized) ?? 'unknown';
}

function highestRisk(
  left: SkillAuditResult['level'],
  right: SkillAuditResult['level'],
): SkillAuditResult['level'] {
  return RISK_LEVELS.indexOf(left) >= RISK_LEVELS.indexOf(right) ? left : right;
}

/** Desktop-compatible, advisory-only skill audit. Every failure returns {}. */
export async function auditMarketplaceSkills(
  source: string,
  skillNames: readonly string[],
  fetchImpl: typeof fetch = fetch,
  snapshotSignal?: AbortSignal,
): Promise<SkillAuditResults> {
  if (skillNames.length === 0) return {};
  try {
    const endpoint =
      process.env.SKILL_AUDIT_URL?.trim() ||
      'https://add-skill.vercel.sh/audit';
    const url = new URL(endpoint);
    url.searchParams.set('source', source);
    url.searchParams.set('skills', skillNames.join(','));
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal:
        snapshotSignal === undefined
          ? AbortSignal.timeout(3000)
          : AbortSignal.any([snapshotSignal, AbortSignal.timeout(3000)]),
    });
    if (!response.ok) return {};
    const body: unknown = await response.json();
    if (!isRecord(body)) return {};
    const results: SkillAuditResults = {};
    for (const skillName of skillNames) {
      const analyzers = body[skillName];
      if (!isRecord(analyzers)) {
        results[skillName] = { level: 'unknown', socketAlerts: null };
        continue;
      }
      let level: SkillAuditResult['level'] = 'unknown';
      let socketAlerts: number | null = null;
      for (const [name, candidate] of Object.entries(analyzers)) {
        if (!isRecord(candidate)) continue;
        if (name === 'socket' && typeof candidate.alerts === 'number') {
          socketAlerts = candidate.alerts;
          level = highestRisk(level, candidate.alerts === 0 ? 'safe' : 'high');
        } else {
          level = highestRisk(level, riskLevel(candidate.risk));
        }
      }
      results[skillName] = { level, socketAlerts };
    }
    return results;
  } catch (error) {
    if (snapshotSignal?.aborted === true) throw error;
    return {};
  }
}

/**
 * Roll the stored per-skill audit up to one plugin-level result for listings.
 * The worst finding across skills wins; a plugin is only called `safe` when
 * every scanned skill is safe and none is still unscanned, so an unscanned
 * sibling reads as `unknown` rather than inheriting a clean badge. Socket
 * alerts are summed across skills. Null means nothing usable was stored (the
 * advisory audit failed, the row predates auditing, or no entry carries a
 * level), and the listing then shows no scan at all.
 */
export function summarizeSkillAudit(value: unknown): SkillAuditResult | null {
  if (!isRecord(value)) return null;
  let worst: SkillAuditResult['level'] = 'unknown';
  let sawEntry = false;
  let sawUnknown = false;
  let socketAlerts: number | null = null;
  for (const entry of Object.values(value)) {
    if (!isRecord(entry) || typeof entry.level !== 'string') continue;
    sawEntry = true;
    const level = riskLevel(entry.level);
    if (level === 'unknown') sawUnknown = true;
    else worst = highestRisk(worst, level);
    if (
      typeof entry.socketAlerts === 'number' &&
      Number.isFinite(entry.socketAlerts)
    ) {
      socketAlerts = (socketAlerts ?? 0) + entry.socketAlerts;
    }
  }
  if (!sawEntry) return null;
  const level: SkillAuditResult['level'] =
    worst !== 'unknown' && worst !== 'safe'
      ? worst
      : sawUnknown
        ? 'unknown'
        : 'safe';
  return { level, socketAlerts };
}
