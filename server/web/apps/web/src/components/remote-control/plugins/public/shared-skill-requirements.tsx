import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import type { SkillDependency } from '@/lib/skills/skill-dependency-extractor';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Badge } from '@canopy/ui-shared/primitives/Badge';

interface SharedSkillRequirementsProps {
  dependencies: SkillDependency[];
}

const KIND_LABELS: Record<SkillDependency['kind'], string> = {
  mcp: 'MCP',
  plugin: 'Plugin',
};

/**
 * "Requires" chips for a public skill share: the MCP servers and plugins the
 * pinned skill content references. Renders nothing when the skill has no
 * detected dependencies so dependency-free shares look exactly as before.
 */
export function SharedSkillRequirements({
  dependencies,
}: SharedSkillRequirementsProps): JSX.Element | null {
  if (dependencies.length === 0) {
    return null;
  }

  return (
    <div className="pt-6 empty:hidden">
      <Stack data-testid="shared-skill-requirements" as="section" gap="inline">
        <Heading level={2} variant="label">
          Requires
        </Heading>
        <ul className="flex flex-wrap gap-2">
          {dependencies.map((dependency) => (
            <li
              key={`${dependency.kind}:${dependency.name}`}
              data-testid="shared-skill-requirement-chip"
              className="inline-flex"
            >
              <Badge>
                {dependency.name}{' '}
                <span className="fg-secondary">
                  {KIND_LABELS[dependency.kind]}
                </span>
              </Badge>
            </li>
          ))}
        </ul>
        <p className="text-s fg-secondary">
          You&apos;ll need these connected in your account for this skill to
          work.
        </p>
      </Stack>
    </div>
  );
}
