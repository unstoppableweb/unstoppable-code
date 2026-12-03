import type { JSX } from 'react';
import {
  SHARED_ARTIFACT_COPY,
  SharedArtifactAutoUpdateField,
  type SharedArtifactAutoUpdateValue,
} from '@canopy/ui-app/shared-artifacts';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import {
  isArtifactRepublishEligibleForm,
  type FormState,
} from './automationFormState';

/**
 * Why the option is shown disabled: undefined when the action can hold a
 * binding, null when the action doesn't offer the option at all.
 * Orchestrator automations and workflows not saved in this app show it
 * disabled with their own reason.
 */
function artifactRepublishUnavailableReason(
  state: FormState,
): string | undefined | null {
  if (isArtifactRepublishEligibleForm(state)) return undefined;
  if (state.actionType === 'app_advisor_prompt')
    return `${ORCHESTRATOR_LABEL} automations can’t keep an artifact updated.`;
  if (state.actionType === 'worktree_pipeline')
    return SHARED_ARTIFACT_COPY.autoUpdateWorkflowSource;
  return null;
}

/**
 * The desktop mount of the shared "Keep an artifact updated" option
 * (CAN-8019). It maps the form state to the shared field: the chosen
 * artifact, the stored binding's title and refusal, and whether the binding
 * belongs to another account. Main creates and revokes the grant when the
 * automation saves; this only edits the choice.
 */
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
  const unavailableReason = artifactRepublishUnavailableReason(state);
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
