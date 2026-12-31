import { Fragment, useEffect, useState, type JSX } from 'react';
import { useCapabilities, useOnboardingTipsStore } from '@canopy/app-state';
import { McpServerIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

const TIP_ID = 'org-project-connectors';

export interface OrgProjectConnector {
  readonly key: string;
  readonly connector: string;
  readonly account?: string;
}

export interface OrgProjectConnectorsNoticeProps {
  readonly connectors: readonly OrgProjectConnector[];
  readonly onAdd: (key: string) => Promise<void>;
}

function ConnectorName({
  connector,
}: {
  connector: OrgProjectConnector;
}): JSX.Element {
  return connector.account === undefined ? (
    <>{connector.connector}</>
  ) : (
    <>
      {connector.connector} (
      <span className={REPLAY_BLOCK_CLASS}>{connector.account}</span>)
    </>
  );
}

function ConnectorList({
  connectors,
}: {
  connectors: readonly OrgProjectConnector[];
}): JSX.Element {
  const last = connectors.length - 1;
  return (
    <>
      {connectors.map((connector, index) => (
        <Fragment key={connector.key}>
          {index === 0 ? '' : index === last ? ' and ' : ', '}
          <ConnectorName connector={connector} />
        </Fragment>
      ))}
    </>
  );
}

export interface OrgProjectConnectorsNoticeViewProps extends OrgProjectConnectorsNoticeProps {
  readonly onDismiss: () => void;
}

export function OrgProjectConnectorsNoticeView({
  connectors,
  onAdd,
  onDismiss,
}: OrgProjectConnectorsNoticeViewProps): JSX.Element | null {
  const [adding, setAdding] = useState<string | null>(null);
  const [failed, setFailed] = useState<OrgProjectConnector | null>(null);
  if (connectors.length === 0) return null;
  const add = (connector: OrgProjectConnector): void => {
    setAdding(connector.key);
    setFailed(null);
    void onAdd(connector.key)
      .catch((): void => setFailed(connector))
      .finally((): void => setAdding(null));
  };
  return (
    <Notice
      icon={<McpServerIcon size={16} aria-hidden="true" />}
      title="Your connectors stay out of organization projects"
      actionsPlacement={connectors.length > 2 ? 'below' : 'trailing'}
      actions={connectors.map((connector) => (
        <NoticeButton
          key={connector.key}
          busy={adding === connector.key}
          disabled={adding !== null && adding !== connector.key}
          onClick={(): void => add(connector)}
          data-testid="org-project-connectors-add"
        >
          Add {connector.connector}
        </NoticeButton>
      ))}
      onDismiss={onDismiss}
      announceDetail
      {...(failed === null
        ? {}
        : {
            detail: (
              <>
                Couldn't add <ConnectorName connector={failed} />. Try again.
              </>
            ),
          })}
      data-testid="org-project-connectors-notice"
    >
      <ConnectorList connectors={connectors} /> no longer{' '}
      {connectors.length === 1 ? 'loads' : 'load'} here. In an organization
      project, your connectors load only where you add them.
    </Notice>
  );
}

export function OrgProjectConnectorsNotice({
  connectors,
  onAdd,
}: OrgProjectConnectorsNoticeProps): JSX.Element | null {
  const keepsTips = useCapabilities().onboardingTips === true;
  const status = useOnboardingTipsStore((state) => state.status);
  const dismissed = useOnboardingTipsStore(
    (state) => state.dismissed[TIP_ID] !== undefined,
  );
  const load = useOnboardingTipsStore((state) => state.load);
  const dismiss = useOnboardingTipsStore((state) => state.dismiss);
  useEffect(() => {
    if (keepsTips) load();
  }, [keepsTips, load]);
  if (!keepsTips || status !== 'ready' || dismissed) return null;
  return (
    <OrgProjectConnectorsNoticeView
      connectors={connectors}
      onAdd={onAdd}
      onDismiss={(): void => dismiss(TIP_ID)}
    />
  );
}
