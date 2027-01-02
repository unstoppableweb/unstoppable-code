import {
  getModelDisplayName,
  resolveKnownModel,
} from '@canopy/desktop-shared/types';
import type { HomeModelRefusalReason } from './homeModelPreflight';

export const FIRST_SEND_FAILED_TITLE = 'Message not sent';

export type HomeModelFailureCause = HomeModelRefusalReason | 'model-rejected';

const FALLBACK_MODEL_LABEL = 'this model';
const MAX_MODEL_LABEL_LENGTH = 100;

function isUsableLabel(label: string): boolean {
  return (
    label.length > 0 &&
    label.length <= MAX_MODEL_LABEL_LENGTH &&
    Array.from(label).every((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
  );
}

export function homeModelDisplayLabel(model: string): string {
  const label = getModelDisplayName(model).trim();
  const unnamed = label === model && resolveKnownModel(model) === undefined;
  return !unnamed && isUsableLabel(label) ? label : FALLBACK_MODEL_LABEL;
}

export function homeModelFailureMessage(
  cause: HomeModelFailureCause,
  modelLabel: string,
): string {
  const label = modelLabel.trim();
  const model =
    label.length === 0 || label === FALLBACK_MODEL_LABEL ? 'This model' : label;
  switch (cause) {
    case 'needs-account':
    case 'needs-purchase':
      return `${model} needs credits. Choose another model.`;
    case 'not-routable':
    case 'org-policy':
    case 'org-gateway':
    case 'unknown-model':
    case 'model-rejected':
      return `${model} couldn’t start this chat.`;
  }
}
