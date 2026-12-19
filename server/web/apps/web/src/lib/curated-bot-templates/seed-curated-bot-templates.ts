import { prisma } from '@/lib/prisma';
import {
  BOT_TEMPLATES,
  type BotTemplate,
} from '@canopy/protocol/bots/bot-templates';
import { deriveBotTemplateFields } from './admin-service';

/** CAN-10551: the gallery's first four, in this order. */
const FEATURED: readonly string[] = [
  'ci-failures',
  'pr-reviewer',
  'daily-standup',
  'project-triage',
];

/** A bundled template without its id and version: catalog content. */
export function bundledBotTemplateContent(template: BotTemplate) {
  return {
    name: template.name,
    description: template.description,
    glyph: template.glyph,
    job: template.job,
    suggestedTriggers: template.suggestedTriggers,
    routines: template.routines,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

/**
 * Creates the bundled templates as catalog entries under their bundled ids,
 * so Bots made from them keep a readable provenance (content version 1).
 * Without `brands` an entry is inactive and linked to no brand; with them it
 * is active and every listed brand follows it. A key that already exists is
 * kept as it is: after the first run the admin API owns every edit.
 */
export async function seedCuratedBotTemplates(
  brandKeys: readonly string[] = [],
): Promise<{ created: string[]; kept: string[] }> {
  const brands = await prisma.brand.findMany({
    where: { key: { in: [...brandKeys] } },
    select: { id: true, key: true },
  });
  const missing = brandKeys.filter(
    (key) => !brands.some((brand) => brand.key === key),
  );
  if (missing.length > 0)
    throw new Error(`Unknown brand(s): ${missing.join(', ')}`);
  const others = BOT_TEMPLATES.filter((entry) => !FEATURED.includes(entry.id));
  const created: string[] = [];
  const kept: string[] = [];
  for (const template of BOT_TEMPLATES) {
    const featured = FEATURED.indexOf(template.id);
    try {
      await prisma.curatedBotTemplate.create({
        data: {
          key: template.id,
          ...deriveBotTemplateFields(bundledBotTemplateContent(template)),
          popular: featured >= 0,
          sortOrder:
            featured >= 0
              ? featured + 1
              : FEATURED.length + others.indexOf(template) + 1,
          active: brands.length > 0,
          brands: {
            create: brands.map((brand) => ({
              brandId: brand.id,
              active: null,
            })),
          },
        },
        select: { key: true },
      });
      created.push(template.id);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      kept.push(template.id);
    }
  }
  return { created, kept };
}
