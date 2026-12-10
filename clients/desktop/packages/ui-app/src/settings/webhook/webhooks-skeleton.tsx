'use client';

import type { JSX } from 'react';
import {
  SettingsRowsGroup,
  SettingsRowsSection,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  WebhookAddButton,
  WebhookTypeRow,
  type WebhookTypeKind,
} from './webhook-rows';
import {
  MESSAGE_WEBHOOKS_TEXT,
  MESSAGE_WEBHOOKS_TITLE,
  WEBHOOKS_SECTION_TITLE,
  WORKFLOW_WEBHOOKS_TEXT,
  WORKFLOW_WEBHOOKS_TITLE,
} from './workflow-webhook-copy';

const noop = (): void => undefined;

const TYPE_ROW: Record<
  WebhookTypeKind,
  { readonly title: string; readonly description: string }
> = {
  message: {
    title: MESSAGE_WEBHOOKS_TITLE,
    description: MESSAGE_WEBHOOKS_TEXT,
  },
  workflow: {
    title: WORKFLOW_WEBHOOKS_TITLE,
    description: WORKFLOW_WEBHOOKS_TEXT,
  },
};

/**
 * The Webhooks group while it is read: the type rows it will show, each its
 * own row with Add, measured into bars. Whether a type is offered isn't
 * known until the read answers, so the rows are not drawn as themselves.
 */
export function WebhookRowsSkeleton({
  kinds,
}: {
  readonly kinds: readonly WebhookTypeKind[];
}): JSX.Element {
  return (
    <Skeleton loading label="Loading webhooks">
      <SettingsRowsGroup>
        {kinds.map((kind) => (
          <WebhookTypeRow
            key={kind}
            kind={kind}
            title={TYPE_ROW[kind].title}
            description={TYPE_ROW[kind].description}
            action={
              <WebhookAddButton onClick={noop} testId={`${kind}-sample-add`} />
            }
            testIdPrefix={`${kind}-webhooks-sample`}
          />
        ))}
      </SettingsRowsGroup>
    </Skeleton>
  );
}

/** The Webhooks section before the page knows which types it offers. */
export function WebhooksSectionSkeleton(): JSX.Element {
  return (
    <SettingsRowsSection
      title={WEBHOOKS_SECTION_TITLE}
      ariaLabel={WEBHOOKS_SECTION_TITLE}
    >
      <WebhookRowsSkeleton kinds={['message', 'workflow']} />
    </SettingsRowsSection>
  );
}
