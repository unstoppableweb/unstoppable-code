'use client';

import { DialogActionFooter } from '@canopy/ui-shared/components';
import { type JSX, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  FeedbackReferenceIdSchema,
  MAX_FEEDBACK_DESCRIPTION_LENGTH,
  MAX_FEEDBACK_TITLE_LENGTH,
  type FeedbackReportResult,
} from '@canopy/protocol/feedback-report';
import {
  Surface,
  Button,
  CopyButton,
  FormField,
  LoadingSpinner,
  SegmentedControl,
  TextArea,
  TextInput,
  Notice,
} from '@canopy/ui-shared/components';

import { trackProductEvent } from '../product-events';
import { FeedbackDialogShell } from './FeedbackDialogShell';
import { FeedbackSubmissionHeldError } from './feedback-submission-held-error';

export { FeedbackSubmissionHeldError } from './feedback-submission-held-error';

export type FeedbackDialogReportType = 'bug' | 'idea';

export interface FeedbackDialogSubmission {
  readonly type: FeedbackDialogReportType;
  readonly description: string;
  readonly title?: string;
}

export interface FeedbackDialogProps {
  readonly appName: string;
  readonly mode?: 'feedback' | 'error';
  readonly onSubmit: (
    submission: FeedbackDialogSubmission,
  ) => Promise<FeedbackReportResult | void>;
  readonly onClose: () => void;
  readonly submitBlocked?: boolean;
  readonly successDetail?: ReactNode;
  readonly attachments?: ReactNode;
  readonly errorActions?: ReactNode;
  readonly note?: ReactNode;
  readonly onDescriptionChange?: (description: string) => void;
  readonly onDraftChange?: (draft: FeedbackDialogSubmission) => void;
  readonly initialReportType?: FeedbackDialogReportType;
  readonly ownerDocument?: Document | undefined;
}

const SUBMIT_ERROR_FALLBACK =
  'Could not submit your feedback. Please try again.';

const REPORT_TYPE_OPTIONS: ReadonlyArray<{
  value: FeedbackDialogReportType;
  label: string;
}> = [
  { value: 'idea', label: 'Idea' },
  { value: 'bug', label: 'Bug' },
];

const FIELD_LABEL_CLASSNAME = 'block text-xs font-medium fg-secondary';

function descriptionPlaceholder(type: FeedbackDialogReportType): string {
  return type === 'bug'
    ? 'What happened, what you expected, and how to reproduce it'
    : 'What you would like to see, and what it would help you do';
}

export function FeedbackDialog({
  appName,
  mode = 'feedback',
  onSubmit,
  onClose,
  submitBlocked = false,
  successDetail,
  attachments,
  errorActions,
  note,
  onDescriptionChange,
  onDraftChange,
  initialReportType,
  ownerDocument,
}: FeedbackDialogProps): JSX.Element {
  const errorMode = mode === 'error';
  const [type, setType] = useState<FeedbackDialogReportType>(
    errorMode ? 'bug' : (initialReportType ?? 'idea'),
  );
  const [description, setDescription] = useState('');
  const [title, setTitle] = useState('');
  useEffect(() => {
    onDraftChange?.({
      type,
      description: description.trim(),
      ...(title.trim() ? { title: title.trim() } : {}),
    });
  }, [type, description, title, onDraftChange]);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submitInFlight = useRef(false);
  const canSubmit =
    description.trim().length > 0 && !submitting && !submitBlocked;

  async function handleSubmit(): Promise<void> {
    if (!canSubmit || submitInFlight.current) return;
    const trimmedTitle = title.trim();
    const trimmedDescription = description.trim();
    if (trimmedDescription.length > MAX_FEEDBACK_DESCRIPTION_LENGTH) {
      setError(
        `Keep this under ${MAX_FEEDBACK_DESCRIPTION_LENGTH.toLocaleString('en-US')} characters.`,
      );
      return;
    }
    if (trimmedTitle.length > MAX_FEEDBACK_TITLE_LENGTH) {
      setError(
        `Keep the title under ${MAX_FEEDBACK_TITLE_LENGTH.toLocaleString('en-US')} characters.`,
      );
      return;
    }
    submitInFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = await onSubmit({
        type,
        description: trimmedDescription,
        ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
      });
      const reference = FeedbackReferenceIdSchema.safeParse(
        result ? result.referenceId : undefined,
      );
      setReferenceId(reference.success ? reference.data : null);
      setSubmitted(true);
      trackProductEvent('Feedback submitted', {
        report_type: type,
        dialog_mode: mode,
        has_title: trimmedTitle.length > 0,
        has_reference_id: reference.success,
      });
    } catch (err: unknown) {
      if (!(err instanceof FeedbackSubmissionHeldError)) {
        setError(
          err instanceof Error && err.message.length > 0
            ? err.message
            : SUBMIT_ERROR_FALLBACK,
        );
      }
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <FeedbackDialogShell
      appName={appName}
      errorMode={errorMode}
      onClose={onClose}
      ownerDocument={ownerDocument}
    >
      {submitted ? (
        <>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 py-4">
            <p
              className="text-s fg-primary"
              data-testid="feedback-modal-success"
            >
              Thanks — your {errorMode ? 'report' : 'feedback'} is with the{' '}
              {appName} team.
            </p>
            {referenceId !== null && (
              <div
                className="flex items-center gap-2 text-xs fg-secondary"
                data-testid="feedback-modal-reference"
              >
                <span>Reference</span>
                <span className="font-mono" data-selectable>
                  {referenceId}
                </span>
                <CopyButton
                  value={referenceId}
                  ariaLabel="Copy reference"
                  title="Copy reference"
                  dataTestId="feedback-modal-reference-copy"
                />
              </div>
            )}
            {successDetail}
          </div>
          <Surface
            variant="section"
            boundary="top"
            padding="dialog-footer"
            className="flex items-center justify-end"
            data-testid="feedback-modal-success-footer"
          >
            <Button
              type="button"
              variant="primary"
              size="compact"
              onClick={onClose}
              data-testid="feedback-modal-done"
            >
              Done
            </Button>
          </Surface>
        </>
      ) : (
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event): void => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <div
            className="grid grid-cols-1 content-start min-h-0 flex-1 overflow-y-auto px-6 py-4 gap-4"
            data-testid="feedback-modal-body"
          >
            {errorMode ? null : (
              <div className="flex flex-col gap-1.5">
                <span className={FIELD_LABEL_CLASSNAME}>Type</span>
                <SegmentedControl
                  label="Feedback type"
                  width="content"
                  value={type}
                  options={REPORT_TYPE_OPTIONS.map((option) => ({
                    value: option.value,
                    label: option.label,
                    dataTestId: `feedback-modal-type-${option.value}`,
                  }))}
                  onChange={setType}
                  disabled={submitting}
                />
              </div>
            )}

            <FormField
              label={errorMode ? 'What were you trying to do?' : 'Description'}
              id="feedback-modal-description"
              {...(errorMode
                ? { description: 'Needed to send the report.' }
                : {})}
            >
              <TextArea
                id="feedback-modal-description"
                data-testid="feedback-modal-description"
                value={description}
                onChange={(event): void => {
                  setDescription(event.target.value);
                  onDescriptionChange?.(event.target.value);
                  setError(null);
                }}
                {...(errorMode
                  ? {}
                  : { placeholder: descriptionPlaceholder(type) })}
                rows={5}
              />
            </FormField>

            {errorMode ? null : (
              <FormField label="Title (optional)" id="feedback-modal-title">
                <TextInput
                  id="feedback-modal-title"
                  type="text"
                  data-testid="feedback-modal-title"
                  value={title}
                  onChange={(event): void => setTitle(event.target.value)}
                  placeholder="Summarized from your description if left blank"
                />
              </FormField>
            )}

            {attachments}

            {error !== null && (
              <Notice
                errorSource="feedback-modal-error"
                intent="destructive"
                data-testid="feedback-modal-error"
                actions={errorActions}
              >
                {error}
              </Notice>
            )}

            {note}
          </div>

          <DialogActionFooter
            center
            gap="item"
            data-testid="feedback-modal-footer"
          >
            <Button
              type="button"
              size="compact"
              onClick={onClose}
              data-testid="feedback-modal-cancel"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="compact"
              disabled={!canSubmit}
              data-testid="feedback-modal-submit"
            >
              {submitting ? (
                <>
                  <LoadingSpinner tone="emphasis" />
                  <span>Submitting…</span>
                </>
              ) : (
                <span>Submit</span>
              )}
            </Button>
          </DialogActionFooter>
        </form>
      )}
    </FeedbackDialogShell>
  );
}
