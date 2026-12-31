import { type JSX } from 'react';
import { Fact, FactList } from '../primitives/FactList';
import { Surface } from '../primitives/Surface';

function formatFrontmatterValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return value.toString();
  return '';
}

export function visibleFrontmatterEntries(
  frontmatter: Record<string, unknown>,
): [string, unknown][] {
  return Object.entries(frontmatter).filter(
    ([, value]) => value !== null && value !== undefined && value !== '',
  );
}

export interface FrontmatterBlockProps {
  readonly frontmatter: Record<string, unknown>;
  readonly className?: string;
}

export function FrontmatterBlock({
  frontmatter,
  className,
}: FrontmatterBlockProps): JSX.Element {
  const entries = visibleFrontmatterEntries(frontmatter);
  if (entries.length === 0) return <></>;

  return (
    <Surface
      variant="subtle"
      padding="default"
      data-selectable
      className={className}
    >
      <FactList size="s" labelMono labelTone="secondary">
        {entries.map(([key, value]) => (
          <Fact key={key} label={key}>
            {formatFrontmatterValue(value)}
          </Fact>
        ))}
      </FactList>
    </Surface>
  );
}
