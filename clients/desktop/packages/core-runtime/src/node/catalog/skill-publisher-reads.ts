import type { PublisherSkillSummary } from '@canopy/protocol';
import { CATALOG_SKILL_PUBLISHER_MAX_ROWS } from '@canopy/protocol/canopy-core';

/*
 * CAN-9911: the public publisher skill catalog (`GET
 * /api/v1/marketplace/skills`) as core-daemon reads it for
 * `core.catalog.skill.publisher.list`. The row checks are Electron main's
 * `listPublisherSkills` (canopy-cloud/publisher-skill-catalog.ts) unchanged;
 * where main throws `invalid-response`, this answers null so the daemon
 * declines and main reads the catalog itself and fails as it always has.
 * A catalog over the wire's bounds is null for the same reason: main has no
 * bound, so only main can answer it in full.
 */

/** The most bytes the daemon reads of the catalog response. */
export const PUBLISHER_SKILL_CATALOG_MAX_BYTES = 8 * 1024 * 1024;

const WIRE_NAME_MAX = 512;
const WIRE_DESCRIPTION_MAX = 65_536;

export function parsePublisherSkillCatalog(
  value: unknown,
): PublisherSkillSummary[] | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('skills' in value) ||
    !Array.isArray(value.skills)
  ) {
    return null;
  }
  const list: unknown[] = value.skills;
  if (list.length > CATALOG_SKILL_PUBLISHER_MAX_ROWS) return null;
  const seen = new Set<string>();
  const rows: PublisherSkillSummary[] = [];
  for (const row of list) {
    if (
      typeof row !== 'object' ||
      row === null ||
      !('externalId' in row) ||
      typeof row.externalId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
        row.externalId,
      ) ||
      !('name' in row) ||
      typeof row.name !== 'string' ||
      !row.name.trim() ||
      !('description' in row) ||
      typeof row.description !== 'string' ||
      !('publisher' in row) ||
      typeof row.publisher !== 'string' ||
      !row.publisher.trim() ||
      seen.has(row.externalId.toLowerCase())
    ) {
      return null;
    }
    if (
      row.name.length > WIRE_NAME_MAX ||
      row.publisher.length > WIRE_NAME_MAX ||
      row.description.length > WIRE_DESCRIPTION_MAX
    )
      return null;
    const externalId = row.externalId.toLowerCase();
    seen.add(externalId);
    rows.push({
      externalId,
      name: row.name,
      description: row.description,
      publisher: row.publisher,
    });
  }
  return rows;
}
