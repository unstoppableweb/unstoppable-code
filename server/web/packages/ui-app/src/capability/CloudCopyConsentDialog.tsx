import { useMemo, useState, type JSX } from 'react';
import type { PipelinePackageAnalysisSummary } from '@canopy/protocol/pipelines';
import {
  Button,
  ChoiceField,
  DialogModal,
  ErrorBanner,
  Heading,
  OverlayScrollArea,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { CapabilityPackageDependencies } from '../sharing/capability-package/CapabilityPackageDependencies';
import {
  computeRequiredResourceIds,
  computeResourceClosureIds,
} from '../sharing/capability-package/capability-package-closure';

export function cloudCopySentPaths(
  analysis: PipelinePackageAnalysisSummary | null,
  selectedOptionalResourceIds: readonly string[],
): string[] {
  const manifest = analysis?.manifest;
  if (manifest === undefined) return [];
  const included = new Set([
    ...computeRequiredResourceIds(manifest),
    ...computeResourceClosureIds(manifest, selectedOptionalResourceIds),
  ]);
  const paths = new Set<string>();
  for (const resource of manifest.resources) {
    if (!included.has(resource.id)) continue;
    for (const tree of resource.trees)
      for (const entry of tree.entries)
        paths.add(`${tree.rootName}/${entry.path}`);
  }
  return [...paths].sort();
}

const WITHHELD_COPY = {
  heading: 'Not sent',
  helper: 'These stay on this computer. The cloud copy goes without them.',
};

export type CloudCopyConsentAudience =
  | 'private'
  | 'public_link'
  | 'team'
  | 'organization';

const KEEP_IN_STEP_AUDIENCE: Record<CloudCopyConsentAudience, string> = {
  private: 'its private copy',
  team: 'the copy your team sees',
  organization: 'the copy your organization sees',
  public_link: 'the copy anyone with its public link sees',
};

const SHARED_AUDIENCE_COPY: Record<
  Exclude<CloudCopyConsentAudience, 'private'>,
  string
> = {
  team: 'your team, so your team sees these changes too',
  organization: 'your organization, so everyone in it sees these changes too',
  public_link: 'a public link, so anyone with the link sees these changes too',
};

export interface CloudCopyConsentChoice {
  readonly keepInStep: boolean;
}

export interface CloudCopyConsentDialogProps {
  readonly subject: {
    readonly kind: 'skill' | 'plugin';
    readonly name: string;
  };
  readonly offerKeepInStep: boolean;
  readonly replacing: boolean;
  readonly audience: CloudCopyConsentAudience;
  readonly analysis: PipelinePackageAnalysisSummary | null;
  readonly loading: boolean;
  readonly analysisError: string | null;
  readonly selectedOptionalResourceIds: readonly string[];
  readonly onToggleOptionalResource: (resourceId: string) => void;
  readonly onRetry: () => void;
  readonly onAdd: (choice: CloudCopyConsentChoice) => Promise<void>;
  readonly onClose: () => void;
  readonly ownerDocument?: Document;
}

export function CloudCopyConsentDialog({
  subject,
  offerKeepInStep,
  replacing,
  audience,
  analysis,
  loading,
  analysisError,
  selectedOptionalResourceIds,
  onToggleOptionalResource,
  onRetry,
  onAdd,
  onClose,
  ownerDocument,
}: CloudCopyConsentDialogProps): JSX.Element {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keepInStep, setKeepInStep] = useState(false);
  const ready =
    analysis?.state === 'ready' && !loading && analysisError === null;
  const sent = useMemo(
    () => cloudCopySentPaths(analysis, selectedOptionalResourceIds),
    [analysis, selectedOptionalResourceIds],
  );
  const action = replacing ? 'Update cloud copy' : 'Add to cloud';

  const add = async (): Promise<void> => {
    if (adding) return;
    setAdding(true);
    setError(null);
    try {
      await onAdd({
        keepInStep: subject.kind === 'skill' && offerKeepInStep && keepInStep,
      });
    } catch (caught) {
      setError(
        caught instanceof Error && caught.message !== ''
          ? caught.message
          : `This ${subject.kind} couldn’t be added to your cloud account. Try again.`,
      );
    } finally {
      setAdding(false);
    }
  };

  return (
    <DialogModal
      ownerDocument={ownerDocument}
      title={
        <>
          {replacing ? 'Update ' : 'Add '}
          <span className={REPLAY_MASK_CLASS}>{subject.name}</span>
          {replacing ? ' in your cloud account?' : ' to your cloud account?'}
        </>
      }
      maxWidth="lg"
      trapFocus
      closeOnBackdrop={!adding}
      closeOnEscape={!adding}
      closeButtonDisabled={adding}
      dataTestId="cloud-copy-consent"
      onClose={onClose}
      footer={
        <div className="flex flex-col gap-2">
          {error !== null && (
            <ErrorBanner
              errorSource="cloud-copy-install"
              className=""
              error={error}
              blockMessageFromReplay
            />
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" disabled={adding} onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!ready}
              loading={adding}
              loadingLabel={replacing ? 'Updating…' : 'Adding…'}
              onClick={(): void => {
                void add();
              }}
              data-testid="cloud-copy-consent-add"
            >
              {action}
            </Button>
          </div>
        </div>
      }
    >
      <div
        className="flex flex-col gap-3"
        data-testid="cloud-copy-consent-body"
      >
        {audience === 'private' ? (
          <p>
            Your cloud chats get a private copy of this {subject.kind}, with the
            files listed here. Nothing is shared with a team, and it stays on
            this computer as it is.
          </p>
        ) : (
          <p data-testid="cloud-copy-consent-audience">
            Your cloud chats use the copy of this {subject.kind} you share with{' '}
            {SHARED_AUDIENCE_COPY[audience]}. The files listed here go to that
            copy, and it stays on this computer as it is.
          </p>
        )}
        {subject.kind === 'plugin' && (
          <p data-testid="cloud-copy-consent-plugin-note">
            Its hooks and MCP or LSP settings never go to the cloud.
          </p>
        )}
        <CapabilityPackageDependencies
          analysis={analysis}
          loading={loading}
          errored={analysisError !== null}
          errorReason={analysisError}
          selectedOptionalResourceIds={selectedOptionalResourceIds}
          onToggleOptionalResource={onToggleOptionalResource}
          onRetry={onRetry}
          subjectLabel={subject.kind}
          withheldCopy={WITHHELD_COPY}
          testIdPrefix="cloud-copy"
          disabled={adding}
        />
        {ready && sent.length > 0 && (
          <div
            className="flex flex-col gap-1.5"
            data-testid="cloud-copy-consent-sent"
          >
            <Heading level={4} variant="title">
              Sent
            </Heading>
            <OverlayScrollArea className="max-h-48">
              <ul
                data-selectable
                className={`flex flex-col gap-0.5 text-xs ${REPLAY_BLOCK_CLASS}`}
              >
                {sent.map((path) => (
                  <li
                    key={path}
                    className="break-all fg-secondary"
                    data-testid="cloud-copy-consent-sent-item"
                  >
                    {path}
                  </li>
                ))}
              </ul>
            </OverlayScrollArea>
          </div>
        )}
        {subject.kind === 'skill' && offerKeepInStep && (
          <ChoiceField
            data-testid="cloud-copy-consent-keep-in-step"
            checked={keepInStep}
            disabled={adding}
            onChange={(event): void => {
              setKeepInStep(event.target.checked);
            }}
            label="Keep the cloud copy up to date"
            description={`Ticked, your later changes to this skill upload without asking you again, when a cloud chat uses it. They go only to this cloud account and ${KEEP_IN_STEP_AUDIENCE[audience]}, with only the files listed here; any other file asks first.`}
          />
        )}
      </div>
    </DialogModal>
  );
}
