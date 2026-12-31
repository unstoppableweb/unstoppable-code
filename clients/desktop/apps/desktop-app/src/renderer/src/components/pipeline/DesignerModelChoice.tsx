import type { JSX } from 'react';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { ModelPicker } from '@/components/chat/ModelPicker';
import {
  designerAgentModelId,
  designerAgentModelListed,
} from '@/lib/designerAgentHarness';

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
        <span className={REPLAY_MASK_CLASS}>{model}</span>
      </span>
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
