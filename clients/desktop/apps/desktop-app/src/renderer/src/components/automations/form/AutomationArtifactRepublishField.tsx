import type { JSX } from 'react';
import {
  SHARED_ARTIFACT_COPY,
  SharedArtifactAutoUpdateField,
  type SharedArtifactAutoUpdateValue,
} from '@canopy/ui-app/shared-artifacts';
import { useBotsOn } from '@canopy/ui-app/workflows';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import {
  isArtifactRepublishEligibleForm,
  type FormState,
} from './automationFormState';

function artifactRepublishUnavailableReason(
  state: FormState,
  botsOn: boolean,
): string | undefined | null {
  if (isArtifactRepublishEligibleForm(state)) return undefined;
  if (state.actionType === 'app_advisor_prompt')
    return `${botsOn ? 'Bot' : ORCHESTRATOR_LABEL} workflows can’t keep an artifact updated.`;
  if (state.actionType === 'worktree_pipeline')
    return SHARED_ARTIFACT_COPY.autoUpdateWorkflowSource;
  return null;
}

export function AutomationArtifactRepublishField({
  state,
  disabled,
  onChange,
}: {
  readonly state: FormState;
  readonly disabled: boolean;
  readonly onChange: (next: FormState) => void;
}): JSX.Element | null {
  const accountId = useCanopyCloudAccountId();
  const unavailableReason = artifactRepublishUnavailableReason(
    state,
    useBotsOn(),
  );
  if (unavailableReason === null) return null;
  const stored = state.artifactRepublishStored;
  const value: SharedArtifactAutoUpdateValue = state.artifactRepublish
    ? { enabled: true, artifactId: state.artifactRepublish.artifactId }
    : { enabled: false };
  const showsStored =
    stored !== undefined &&
    stored.artifactId === state.artifactRepublish?.artifactId;
  return (
    <SharedArtifactAutoUpdateField
      value={value}
      disabled={disabled}
      {...(unavailableReason === undefined ? {} : { unavailableReason })}
      {...(showsStored
        ? {
            storedTitle: stored.artifactTitle,
            refused: stored.refusedAt !== undefined,
            reselectionRequired: stored.reselectionRequired === true,
            otherAccount:
              accountId !== null &&
              accountId !== '' &&
              accountId !== stored.accountId,
          }
        : {})}
      onChange={(next): void => {
        const rest: FormState = { ...state };
        delete rest.artifactRepublish;
        onChange(
          next.enabled
            ? {
                ...rest,
                artifactRepublish: {
                  artifactId: next.artifactId,
                  ...(stored?.artifactId === next.artifactId &&
                  stored.refusedAt !== undefined
                    ? { reselected: true }
                    : {}),
                },
              }
            : rest,
        );
      }}
    />
  );
}
