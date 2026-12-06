import { useState, type JSX, type ReactNode } from 'react';
import type {
  AccountOrganizationSettingsClient,
  SettingsNavigationPort,
} from '@canopy/app-core/settings';
import { SettingsOperationError } from '@canopy/protocol/settings';
import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import {
  SettingsHostProvider,
  type SettingsImageProps,
  type SettingsLinkProps,
  type SettingsUiHost,
} from '@canopy/ui-app/settings/host';
import {
  MessagingAppRow,
  MessagingAppsSection,
  MessagingChangeComputerDialog,
  MessagingConnectDialog,
  type MessagingAppEntry,
  type MessagingComputerOption,
} from '@canopy/ui-app/settings/messaging';
import { Button } from '@canopy/ui-shared/components';
import { SpecimenPanel } from './componentsLabParts';
import type { ComponentsLabEntry } from './componentsLabCatalog';

// The Messaging apps section's rows and dialogs (CAN-9004, its lab sheet
// CAN-9039): every row state the design review approved, rendered with the
// shared components over a stand-in settings host that reads and writes
// nothing. Copy mirrors the shared and per-channel copy modules.

function noop(): void {
  // A specimen changes nothing.
}

const LAB_CLIENT: AccountOrganizationSettingsClient = {
  read: () => Promise.reject(new SettingsOperationError({ code: 'offline' })),
  write: () => Promise.reject(new SettingsOperationError({ code: 'offline' })),
  subscribe: () => noop,
};

function LabLink({ children, className }: SettingsLinkProps): JSX.Element {
  return <span className={className}>{children}</span>;
}

function LabImage({ alt }: SettingsImageProps): JSX.Element {
  return <span role="img" aria-label={alt} />;
}

const LOGGER = { debug: noop, info: noop, warn: noop, error: noop };
const ROUTER = { push: noop, replace: noop, refresh: noop, back: noop };
const SEARCH_PARAMS = new URLSearchParams();
const NAVIGATION: SettingsNavigationPort = {
  navigate: noop,
  replaceQuery: noop,
  back: noop,
  href: () => '#',
  openExternal: noop,
  openOAuth: noop,
};
const BRAND = {
  id: 'sample',
  displayName: 'Sample app',
  internalName: 'sample',
};
const WORKSPACE = {
  enabled: false,
  accountKey: 'sample-account',
  workspaceContext: PERSONAL_WORKSPACE_CONTEXT,
  selectOrganization: noop,
  selectPersonal: noop,
};

const LAB_HOST: SettingsUiHost = {
  client: LAB_CLIENT,
  Link: LabLink,
  Image: LabImage,
  storage: { readOrganizationId: () => null, writeOrganizationId: noop },
  privacy: { blockClassName: '', maskClassName: '' },
  webOrigin: () => 'https://example.com',
  logger: () => LOGGER,
  useRouter: () => ROUTER,
  usePathname: () => '/account/connections',
  useSearchParams: () => SEARCH_PARAMS,
  useNavigation: () => NAVIGATION,
  useBrand: () => BRAND,
  useScrollElement: () => null,
  useTopUpFeePercent: () => 0,
  useWorkspaceContext: () => WORKSPACE,
};

function LabSettings({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SettingsHostProvider host={LAB_HOST}>{children}</SettingsHostProvider>
  );
}

function fix(label: string): JSX.Element {
  return (
    <Button size="compact" variant="secondary" onClick={noop}>
      {label}
    </Button>
  );
}

const FULL_MENU = {
  onPause: noop,
  onChangeComputer: noop,
  onDisconnect: noop,
};

const CONNECTED: readonly MessagingAppEntry[] = [
  {
    key: 'slack-active',
    connected: true,
    row: (
      <MessagingAppRow
        channel="slack"
        title="Northwind · Slack"
        state="Starts work on this computer"
        menu={FULL_MENU}
        menuName="Northwind"
        testIdPrefix="lab-slack-active"
      />
    ),
  },
  {
    key: 'slack-paused',
    connected: true,
    row: (
      <MessagingAppRow
        channel="slack"
        title="Design team · Slack"
        state="Paused. Messages don't start work."
        fix={fix('Resume')}
        menu={{ paused: true, onChangeComputer: noop, onDisconnect: noop }}
        menuName="Design team"
        testIdPrefix="lab-slack-paused"
      />
    ),
  },
  {
    key: 'telegram-not-listening',
    connected: true,
    row: (
      <MessagingAppRow
        channel="telegram"
        title="@sam · Telegram"
        privateTitle
        attention
        state="This computer isn't listening for Telegram messages"
        fix={fix('Turn on')}
        menu={FULL_MENU}
        menuName="@sam"
        menuFallbackName="Telegram account"
        testIdPrefix="lab-telegram-off"
      />
    ),
  },
  {
    key: 'discord-update',
    connected: true,
    row: (
      <MessagingAppRow
        channel="discord"
        title="sam · Discord"
        privateTitle
        attention
        state="Update Sample app on Studio Mac to use Discord"
        menu={{ onChangeComputer: noop, onDisconnect: noop }}
        menuName="sam"
        menuFallbackName="Discord account"
        testIdPrefix="lab-discord-update"
      />
    ),
  },
  {
    key: 'webhook-offline',
    connected: true,
    row: (
      <MessagingAppRow
        channel="webhook"
        title="Webhook"
        state="Studio Mac is offline, so messages wait until it's back"
        fix={fix('Manage tokens')}
        testIdPrefix="lab-webhook-offline"
      />
    ),
  },
];

const NOT_CONNECTED: readonly MessagingAppEntry[] = [
  {
    key: 'slack-add',
    connected: false,
    row: (
      <MessagingAppRow
        channel="slack"
        title="Slack"
        state="Mention @sample to start work on this computer"
        fix={fix('Connect')}
        testIdPrefix="lab-slack-add"
      />
    ),
  },
  {
    key: 'telegram-connect',
    connected: false,
    row: (
      <MessagingAppRow
        channel="telegram"
        title="Telegram"
        state="Message the Sample app bot to start work on this computer"
        fix={fix('Connect')}
        testIdPrefix="lab-telegram-connect"
      />
    ),
  },
  {
    key: 'webhook-create',
    connected: false,
    row: (
      <MessagingAppRow
        channel="webhook"
        title="Webhook"
        state="Send messages from Shortcuts, n8n, Zapier or scripts"
        fix={fix('Create token')}
        testIdPrefix="lab-webhook-create"
      />
    ),
  },
];

const COMPUTERS: readonly MessagingComputerOption[] = [
  { value: 'this', label: 'This computer (MacBook Pro)', online: true },
  { value: 'studio', label: 'Studio Mac', online: true },
  { value: 'old', label: 'Old laptop', online: false },
];

type OpenDialog = 'connect' | 'connect-error' | 'change' | 'change-error';

function DialogsSpecimen(): JSX.Element {
  const [open, setOpen] = useState<OpenDialog | null>(null);
  const [computer, setComputer] = useState<string | null>('this');
  const close = (): void => setOpen(null);
  return (
    <div className="flex flex-wrap gap-3">
      <Button size="compact" onClick={() => setOpen('connect')}>
        Connect
      </Button>
      <Button size="compact" onClick={() => setOpen('connect-error')}>
        Connect, refused
      </Button>
      <Button size="compact" onClick={() => setOpen('change')}>
        Change computer
      </Button>
      <Button size="compact" onClick={() => setOpen('change-error')}>
        Change computer, refused
      </Button>
      {open === 'connect' || open === 'connect-error' ? (
        <MessagingConnectDialog
          title="Connect Telegram"
          message="Messages you send the Sample app bot start work on the computer you choose. Only your own messages reach it."
          computers={{
            options: COMPUTERS,
            value: computer,
            onChange: setComputer,
          }}
          confirmLabel="Open Telegram"
          onConfirm={noop}
          onCancel={close}
          error={
            open === 'connect-error'
              ? "Couldn't start connecting. Try again."
              : null
          }
          testIdPrefix="lab-messaging"
        />
      ) : null}
      {open === 'change' || open === 'change-error' ? (
        <MessagingChangeComputerDialog
          who="Northwind on Slack"
          options={COMPUTERS}
          saving={false}
          onSave={() => Promise.resolve(true)}
          onCancel={close}
          error={
            open === 'change-error'
              ? "That computer isn't set up for agents anymore. Choose another."
              : null
          }
          testIdPrefix="lab-messaging"
        />
      ) : null}
    </div>
  );
}

function MessagingAppsSpecimen(): JSX.Element {
  return (
    <LabSettings>
      <div className="flex max-w-160 flex-col gap-8">
        <SpecimenPanel
          title="Connected, then Available"
          hint="One row per linked identity: its name, one line of state and at most one fix; the More menu holds Pause or Resume, Change computer and Disconnect"
        >
          <MessagingAppsSection
            channels={[
              { entries: [...CONNECTED, ...NOT_CONNECTED], loading: false },
            ]}
          />
        </SpecimenPanel>
        <SpecimenPanel
          title="One list alone"
          hint="With nothing connected, the list's heading is the section's name"
        >
          <MessagingAppsSection
            channels={[{ entries: NOT_CONNECTED, loading: false }]}
          />
        </SpecimenPanel>
        <SpecimenPanel
          title="Web with no computer for agents"
          hint="Nothing linked and no computer: one row that says how to get one"
        >
          <MessagingAppsSection
            channels={[{ entries: [], loading: false, noComputer: true }]}
          />
        </SpecimenPanel>
        <SpecimenPanel
          title="Dialogs"
          hint="Connect and Change computer are dialogs, never inline forms; a refusal shows inside the dialog"
        >
          <DialogsSpecimen />
        </SpecimenPanel>
      </div>
    </LabSettings>
  );
}

/** Settings → Connections → Messaging apps, shared by desktop and web. */
export const MESSAGING_APPS_LAB_ENTRIES: readonly ComponentsLabEntry[] = [
  {
    id: 'messaging-apps',
    name: 'Messaging apps',
    group: 'Unified',
    note: 'Settings → Connections → Messaging apps: one heading over Connected then Available, one row per linked identity with one line of state and at most one fix, a More menu for Pause or Resume, Change computer and Disconnect, and Connect and Change computer as dialogs. Shared by desktop and web.',
    source: 'packages/ui-app/src/settings/messaging/MessagingAppsSection.tsx',
    components: [
      'MessagingAppsSection',
      'MessagingAppRow',
      'MessagingConnectDialog',
      'MessagingChangeComputerDialog',
    ],
    prs: [11975],
    View: MessagingAppsSpecimen,
  },
];
