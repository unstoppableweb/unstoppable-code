import type { JSX } from 'react';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { ModelPicker } from '@/components/chat/ModelPicker';
import {
  designerAgentModelId,
  designerAgentModelListed,
} from '@/lib/designerAgentHarness';

/**
 * A step's model in the Designer's Setup: the desktop model picker for a
 * model the catalog lists, or the default. A model it doesn't list (an
 * OpenCode or custom ID) is authored text: it shows masked in replay
 * beside a labelless picker, since the picker's trigger and its tooltip
 * would show it unmasked.
 */
export function DesignerModelChoice({
  pipeline,
  model,
  select,
  defaultLabel,
  tooltip,
  disabled,
}: {
  readonly pipeline: Pick<Pipeline, 'model_aliases'>;
  readonly model: string | undefined;
  readonly select: (model: string | undefined) => void;
  readonly defaultLabel: string;
  readonly tooltip: string;
  readonly disabled: boolean;
}): JSX.Element {
  // A model named as the catalog lists it. An alias (the workflow's own,
  // or `$`) resolves to one, but the picker would show the alias itself.
  const listed =
    model === undefined ||
    (designerAgentModelId(pipeline, model) === model.trim() &&
      designerAgentModelListed(pipeline, model));
  if (listed)
    return (
      <ModelPicker
        capsule
        currentModel={model}
        onModelChange={(next) => select(next)}
        allowWorkspaceDefault
        workspaceDefaultLabel={defaultLabel}
        placeholderLabel={defaultLabel}
        hideAgents
        disabled={disabled}
        triggerTooltip={tooltip}
      />
    );
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 truncate font-mono text-s fg-primary">
        {/* Authored: never recorded. */}
        <span className={REPLAY_MASK_CLASS}>{model}</span>
      </span>
      {/* Labelless, so neither its trigger nor its tooltip names the ID;
          its menu picks another model or the default. */}
      <ModelPicker
        capsule
        hideLabel
        currentModel={undefined}
        onModelChange={(next) => select(next)}
        allowWorkspaceDefault
        workspaceDefaultLabel={defaultLabel}
        placeholderLabel={defaultLabel}
        hideAgents
        disabled={disabled}
        triggerTooltip="Change model"
      />
    </div>
  );
}
