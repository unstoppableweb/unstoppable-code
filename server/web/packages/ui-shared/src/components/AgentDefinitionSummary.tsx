import { DescriptionMarkdown } from './DescriptionMarkdown';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import { Stack } from '../primitives/Stack';
import type { JSX } from 'react';
import { describeAgentBaseModel } from '@canopy/protocol/agents';
import { Fact, FactList } from '../primitives/FactList';
import { Heading } from '../primitives/Heading';
import { EmptyStateText } from '../primitives/StatusBlocks';
import { Surface } from '../primitives/Surface';

export interface AgentDefinitionSummaryPlugin {
  key: string;
  label: string;
}

export function AgentInstructionsMarkdown({
  instructions,
  dataTestId = 'agent-definition-instructions',
  scroll = true,
}: {
  readonly instructions: string;
  readonly dataTestId?: string;
  readonly scroll?: boolean;
}): JSX.Element {
  if (instructions.trim() === '') {
    return (
      <p className="text-s" data-testid={dataTestId}>
        <EmptyStateText title="No additional instructions." tone="secondary" />
      </p>
    );
  }
  const markdown = (
    <DescriptionMarkdown tone="primary">{instructions}</DescriptionMarkdown>
  );
  if (!scroll) return <div data-testid={dataTestId}>{markdown}</div>;
  return (
    <OverlayScrollArea
      className="max-h-96"
      viewportClassName="overscroll-contain"
      viewportProps={{ 'data-testid': dataTestId }}
    >
      {markdown}
    </OverlayScrollArea>
  );
}

export interface AgentDefinitionSummaryProps {
  baseModel?: string;
  instructions: string;
  plugins: readonly AgentDefinitionSummaryPlugin[];
  pluginsLabel?: string;
  pluginsEmptyLabel?: string;
}

export function AgentDefinitionSummary({
  baseModel,
  instructions,
  plugins,
  pluginsLabel = 'Plugins',
  pluginsEmptyLabel = 'No plugins required.',
}: AgentDefinitionSummaryProps): JSX.Element {
  return (
    <Stack gap="section" data-testid="agent-definition-summary">
      {baseModel !== undefined && (
        <Surface variant="base" corner="16" padding="default">
          <FactList layout="stacked" size="s">
            <Fact
              label={
                <span className="text-xs font-medium fg-secondary">
                  Base model
                </span>
              }
            >
              {describeAgentBaseModel(baseModel)}
            </Fact>
          </FactList>
        </Surface>
      )}

      <Stack as="section" gap="inline">
        <Heading level={2} variant="title">
          Instructions
        </Heading>
        <Surface variant="base" corner="16" padding="default">
          <AgentInstructionsMarkdown instructions={instructions} />
        </Surface>
      </Stack>

      <Stack as="section" gap="inline">
        <Heading level={2} variant="title">
          {pluginsLabel}
        </Heading>
        {plugins.length === 0 ? (
          <p className="text-s">
            <EmptyStateText title={pluginsEmptyLabel} tone="secondary" />
          </p>
        ) : (
          <Stack as="ul" gap="inline">
            {plugins.map((plugin) => (
              <Surface
                as="li"
                key={plugin.key}
                variant="base"
                corner="16"
                padding="compact"
              >
                <span className="text-s">{plugin.label}</span>
              </Surface>
            ))}
          </Stack>
        )}
      </Stack>
    </Stack>
  );
}
