import { Fragment, useState, type JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';

export interface OrganizationItemLeftOut {
  readonly key: string;
  readonly name: string;
}

export interface OrganizationItemsLeftOutNoticeProps {
  readonly items: readonly OrganizationItemLeftOut[];
  readonly onRemove: () => Promise<void>;
}

function ItemList({
  items,
}: {
  items: readonly OrganizationItemLeftOut[];
}): JSX.Element {
  const last = items.length - 1;
  return (
    <>
      {items.map((item, index) => (
        <Fragment key={item.key}>
          {index === 0 ? '' : index === last ? ' and ' : ', '}
          {item.name}
        </Fragment>
      ))}
    </>
  );
}

export function OrganizationItemsLeftOutNotice({
  items,
  onRemove,
}: OrganizationItemsLeftOutNoticeProps): JSX.Element | null {
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const itemsKey = items.map((item) => item.key).join('\u0000');
  if (items.length === 0 || dismissedKey === itemsKey) return null;
  const remove = (): void => {
    setRemoving(true);
    setFailed(false);
    void onRemove()
      .catch((): void => setFailed(true))
      .finally((): void => setRemoving(false));
  };
  return (
    <Notice
      title="Organization items no longer load"
      actions={
        <NoticeButton
          busy={removing}
          onClick={remove}
          data-testid="organization-items-left-out-remove"
        >
          Remove from chat
        </NoticeButton>
      }
      onDismiss={(): void => setDismissedKey(itemsKey)}
      announceDetail
      {...(failed ? { detail: <>Couldn't remove them. Try again.</> } : {})}
      data-testid="organization-items-left-out-notice"
    >
      <ItemList items={items} /> {items.length === 1 ? 'isn’t' : 'aren’t'}{' '}
      shared with this project anymore, so{' '}
      {items.length === 1 ? 'it doesn’t' : 'they don’t'} load here.
    </Notice>
  );
}
