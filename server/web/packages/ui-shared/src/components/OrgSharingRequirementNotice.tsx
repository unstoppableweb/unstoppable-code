import type { JSX } from 'react';
import { Button } from '../primitives/Button';
import { DialogModal } from '../primitives/DialogModal';
import {
  DATA_SHARING_SCOPE_LABELS,
  DATA_SHARING_SCOPE_ORDER,
  type DataSharingScopeKey,
} from '../lib/data-sharing-features';
import { Lock } from '../icons/AppIcons';

const NOTICE_ID = 'org-sharing-notice';

export const ORG_SHARING_NOTICE_COPY = {
  titleSuffix: 'manages some data sharing',
  personalWork: 'Your Personal work still follows your own choices.',
  dismiss: 'Got it',
} as const;

export interface OrgSharingRequirementNoticeProps {
  readonly organizationName: string;
  readonly requiredScopes: readonly DataSharingScopeKey[];
  readonly onDismiss: () => void;
}

function OrganizationName({ name }: { readonly name: string }): JSX.Element {
  return (
    <span
      className="inline-block max-w-full truncate align-bottom"
      title={name}
    >
      {name}
    </span>
  );
}

export function OrgSharingRequirementNotice({
  organizationName,
  requiredScopes,
  onDismiss,
}: OrgSharingRequirementNoticeProps): JSX.Element {
  const scopes = DATA_SHARING_SCOPE_ORDER.filter((scope) =>
    requiredScopes.includes(scope),
  );
  return (
    <DialogModal
      title={
        <>
          <OrganizationName name={organizationName} />{' '}
          {ORG_SHARING_NOTICE_COPY.titleSuffix}
        </>
      }
      titleId={`${NOTICE_ID}-title`}
      maxWidth="md"
      onClose={onDismiss}
      dataTestId={NOTICE_ID}
      initialFocus="dialog"
      footer={
        <Button
          variant="primary"
          size="compact"
          onClick={onDismiss}
          data-testid={`${NOTICE_ID}-dismiss`}
        >
          {ORG_SHARING_NOTICE_COPY.dismiss}
        </Button>
      }
    >
      <div className="flex min-w-0 flex-col gap-2 text-s">
        <p className="fg-secondary">
          For work in <OrganizationName name={organizationName} /> projects,
          your organization requires you to share:
        </p>
        <ul className="flex min-w-0 flex-col gap-2 fg-primary">
          {scopes.map((scope) => (
            <li
              key={scope}
              className="flex min-w-0 items-center gap-2"
              data-testid={`${NOTICE_ID}-row-${scope}`}
            >
              <Lock
                size="sm"
                aria-hidden="true"
                className="shrink-0 fg-tertiary"
              />
              {DATA_SHARING_SCOPE_LABELS[scope]}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-s fg-secondary">
        {ORG_SHARING_NOTICE_COPY.personalWork}
      </p>
    </DialogModal>
  );
}
