import { useState, type JSX } from 'react';
import type { IssueTrackerSiteConnection } from '@canopy/protocol/canopy-core';
import {
  Button,
  SettingsRowsGroup,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import {
  IssueTrackerChoiceRow,
  IssueTrackerConnectDialog,
  issueTrackerConnectProblem,
  IssueTrackerSitesView,
  type IssueTrackerOffer,
} from '@canopy/ui-app/issue-trackers';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

type Choice = Parameters<typeof IssueTrackerChoiceRow>[0]['value'];

const OFFERS: readonly IssueTrackerOffer[] = [
  { provider: { id: 'linear', label: 'Linear' }, site: null },
  { provider: { id: 'example', label: 'Example tracker' }, site: null },
];

const SAVE_FAILURE: SettingsRowFailure = {
  message: 'Couldn’t save the issue tracker.',
  errorSource: 'lab-issue-tracker-choice',
  onRetry: () => undefined,
};

function ChoiceCell({
  label,
  id,
  initial,
  busy = false,
  readOnly = false,
  failure = null,
}: {
  readonly label: string;
  readonly id: string;
  readonly initial: Choice;
  readonly busy?: boolean;
  readonly readOnly?: boolean;
  readonly failure?: SettingsRowFailure | null;
}): JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <SpecimenCell label={label} wide>
      <div className="w-full">
        <IssueTrackerChoiceRow
          id={id}
          value={value}
          offers={OFFERS}
          defaultLabel="Automatic"
          description="Where this project looks up issues. Automatic uses the trackers you’ve connected."
          onChange={setValue}
          busy={busy}
          readOnly={readOnly}
          failure={failure}
        />
      </div>
    </SpecimenCell>
  );
}

export function IssueTrackerChoiceSheet(): JSX.Element {
  return (
    <SpecimenPanel title="IssueTrackerChoiceRow">
      <SpecimenGrid min={520}>
        <ChoiceCell
          label="No choice"
          id="lab-issue-tracker-default"
          initial={null}
        />
        <ChoiceCell
          label="A tracker chosen"
          id="lab-issue-tracker-chosen"
          initial={{ providerId: 'linear', site: null }}
        />
        <ChoiceCell
          label="A saved tracker this app no longer offers"
          id="lab-issue-tracker-unknown"
          initial={{ providerId: 'retired', site: 'acme.example' }}
        />
        <ChoiceCell
          label="Saving"
          id="lab-issue-tracker-saving"
          initial={{ providerId: 'linear', site: null }}
          busy
        />
        <ChoiceCell
          label="Read only"
          id="lab-issue-tracker-read-only"
          initial={{ providerId: 'linear', site: null }}
          readOnly
        />
        <ChoiceCell
          label="The change did not save"
          id="lab-issue-tracker-failed"
          initial={null}
          failure={SAVE_FAILURE}
        />
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

const JIRA = { id: 'jira', label: 'Jira' };

const SITES: readonly IssueTrackerSiteConnection[] = [
  {
    site: 'acme.atlassian.net',
    linkHost: null,
    account: 'sam@acme.example',
    state: 'connected',
  },
  {
    site: 'globex.atlassian.net',
    linkHost: 'jira.globex.example',
    account: 'sam@globex.example',
    state: 'reconnect',
  },
  {
    site: 'initech.atlassian.net',
    linkHost: null,
    account: 'sam@initech.example',
    state: 'unreachable',
  },
];

const READ_FAILURE: SettingsRowFailure = {
  message: "Couldn't read your Jira connections.",
  errorSource: 'lab-issue-tracker-sites',
  onRetry: () => undefined,
};

const NO_ACTION = (): void => undefined;

function SitesCell({
  label,
  connections,
  failure = null,
}: {
  readonly label: string;
  readonly connections: readonly IssueTrackerSiteConnection[] | null;
  readonly failure?: SettingsRowFailure | null;
}): JSX.Element {
  return (
    <SpecimenCell label={label} wide>
      <div className="w-full">
        <SettingsRowsGroup>
          <IssueTrackerSitesView
            provider={JIRA}
            connections={connections}
            failure={failure}
            onConnect={NO_ACTION}
            onReconnect={NO_ACTION}
            onDisconnect={NO_ACTION}
          />
        </SettingsRowsGroup>
      </div>
    </SpecimenCell>
  );
}

type OpenDialog = 'connect' | 'refused' | 'reconnect';

export function IssueTrackerSitesSheet(): JSX.Element {
  const [open, setOpen] = useState<OpenDialog | null>(null);
  return (
    <SpecimenPanel title="IssueTrackerSitesView and IssueTrackerConnectDialog">
      <SpecimenGrid min={520}>
        <SitesCell label="Checking" connections={null} />
        <SitesCell label="No sites" connections={[]} />
        <SitesCell
          label="Connected, refused and unreachable sites"
          connections={SITES}
        />
        <SitesCell
          label="The connections could not be read"
          connections={null}
          failure={READ_FAILURE}
        />
        <SpecimenCell label="Dialogs" wide>
          <Button size="compact" onClick={() => setOpen('connect')}>
            Connect
          </Button>
          <Button size="compact" onClick={() => setOpen('refused')}>
            Refused
          </Button>
          <Button size="compact" onClick={() => setOpen('reconnect')}>
            Reconnect
          </Button>
        </SpecimenCell>
      </SpecimenGrid>
      {open === null ? null : (
        <IssueTrackerConnectDialog
          provider={JIRA}
          reconnecting={
            open === 'reconnect'
              ? {
                  site: 'globex.atlassian.net',
                  name: 'jira.globex.example',
                  account: 'sam@globex.example',
                }
              : null
          }
          tokenPageUrl="https://id.atlassian.com/manage-profile/security/api-tokens"
          busy={false}
          problem={
            open === 'refused'
              ? issueTrackerConnectProblem(JIRA.label, 'unauthorized')
              : null
          }
          onSubmit={NO_ACTION}
          onClose={() => setOpen(null)}
        />
      )}
    </SpecimenPanel>
  );
}
