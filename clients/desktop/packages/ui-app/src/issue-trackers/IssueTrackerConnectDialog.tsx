import { useId, useState, type FormEvent, type JSX } from 'react';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import {
  Button,
  DialogModal,
  ErrorBanner,
  FormField,
  TextInput,
  TextLink,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { IssueTrackerConnectProblem } from './issue-tracker-connect-copy';

export interface IssueTrackerConnectDraft {
  readonly site: string;
  readonly account: string;
  readonly secret: string;
}

export interface IssueTrackerConnectDialogProps {
  readonly provider: Pick<IssueTrackerProviderDescriptor, 'id' | 'label'>;
  readonly reconnecting?: {
    readonly site: string;
    readonly name: string;
    readonly account: string;
  } | null;
  readonly tokenPageUrl: string;
  readonly busy: boolean;
  readonly problem: IssueTrackerConnectProblem | null;
  readonly onSubmit: (draft: IssueTrackerConnectDraft) => void;
  readonly onClose: () => void;
}

export function IssueTrackerConnectDialog({
  provider,
  reconnecting = null,
  tokenPageUrl,
  busy,
  problem,
  onSubmit,
  onClose,
}: IssueTrackerConnectDialogProps): JSX.Element {
  const [site, setSite] = useState(reconnecting?.site ?? '');
  const [account, setAccount] = useState(reconnecting?.account ?? '');
  const [secret, setSecret] = useState('');
  const formId = useId();
  const testId = `${provider.id}-connect-dialog`;
  const complete =
    site.trim() !== '' && account.trim() !== '' && secret.trim() !== '';
  const fieldError = (
    field: NonNullable<IssueTrackerConnectProblem['field']>,
  ): string | undefined =>
    problem?.field === field ? problem.message : undefined;
  const formProblem =
    problem !== null &&
    (problem.field === null ||
      (problem.field === 'site' && reconnecting !== null))
      ? problem.message
      : null;

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!complete || busy) return;
    onSubmit({
      site: site.trim(),
      account: account.trim(),
      secret: secret.trim(),
    });
  };

  return (
    <DialogModal
      title={
        reconnecting === null
          ? `Connect ${provider.label}`
          : `Reconnect ${reconnecting.name}`
      }
      maxWidth="sm"
      dataTestId={testId}
      onClose={busy ? (): void => undefined : onClose}
      closeButtonDisabled={busy}
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      footer={
        <>
          <Button
            size="compact"
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            size="compact"
            variant="primary"
            disabled={!complete}
            loading={busy}
            loadingLabel="Connecting…"
            data-testid={`${testId}-submit`}
          >
            {reconnecting === null ? `Connect ${provider.label}` : 'Reconnect'}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={submit}
        className="flex flex-col gap-4"
        autoComplete="off"
      >
        <ErrorBanner
          errorSource={`${provider.id}-connect-dialog`}
          error={formProblem}
        />
        {reconnecting === null ? (
          <FormField label="Site" error={fieldError('site')} announce>
            {(control) => (
              <TextInput
                {...control}
                density="settings"
                data-dialog-initial-focus=""
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                value={site}
                disabled={busy}
                onChange={(event) => setSite(event.target.value)}
                placeholder="your-company.atlassian.net"
                data-testid={`${testId}-site`}
              />
            )}
          </FormField>
        ) : null}
        <FormField label="Email" error={fieldError('account')} announce>
          {(control) => (
            <div className={REPLAY_BLOCK_CLASS}>
              <TextInput
                {...control}
                density="settings"
                type="email"
                autoComplete="off"
                spellCheck={false}
                value={account}
                disabled={busy}
                onChange={(event) => setAccount(event.target.value)}
                placeholder="you@your-company.com"
                data-testid={`${testId}-account`}
              />
            </div>
          )}
        </FormField>
        <FormField
          label="API token"
          error={fieldError('secret')}
          announce
          description={
            <>
              Create one without scopes on your{' '}
              <TextLink
                href={tokenPageUrl}
                size="xs"
                target="_blank"
                rel="noopener noreferrer"
              >
                Atlassian API tokens page
              </TextLink>
            </>
          }
        >
          {(control) => (
            <div className={REPLAY_BLOCK_CLASS}>
              <TextInput
                {...control}
                density="settings"
                type="password"
                autoComplete="off"
                spellCheck={false}
                data-dialog-initial-focus={
                  reconnecting === null ? undefined : ''
                }
                value={secret}
                disabled={busy}
                onChange={(event) => setSecret(event.target.value)}
                data-testid={`${testId}-secret`}
              />
            </div>
          )}
        </FormField>
      </form>
    </DialogModal>
  );
}
