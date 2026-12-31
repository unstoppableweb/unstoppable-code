import { WEB_BRANDS } from '@canopy/brand/web';
import {
  extractSkillDependencies as extractSkillDependenciesFromContent,
  type SkillDependency,
} from '@canopy/protocol/skills';
import { parseSkillFrontmatter } from '@/lib/skills/skill-parser';

export {
  parseStoredSkillDependencies,
  skillDependenciesToEnvironmentRequirements,
} from '@canopy/protocol/skills';
export type {
  SkillDependency,
  SkillDependencyKind,
} from '@canopy/protocol/skills';

const BUILTIN_TOOL_NAMESPACES = WEB_BRANDS.map(
  (brand) => brand.tools.namespace,
);

export function extractSkillDependencies(rawSkill: string): SkillDependency[] {
  return extractSkillDependenciesFromContent(rawSkill, {
    builtinToolNamespaces: BUILTIN_TOOL_NAMESPACES,
    frontmatter: parseSkillFrontmatter(rawSkill),
  });
}
