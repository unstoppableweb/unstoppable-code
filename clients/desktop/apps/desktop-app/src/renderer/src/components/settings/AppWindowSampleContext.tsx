import { useLayoutEffect, useRef, type JSX } from 'react';
import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import { SidebarContextRow } from '@canopy/ui-app';
import { SidebarContextHeader } from '@canopy/ui-app/sidebar';
import { TitlebarIconButton } from '@canopy/ui-shared/components';
import { SearchIcon } from '@canopy/ui-shared/icons/AppIcons';

const NO_ORGANIZATIONS = [] as const;

const noop = (): void => undefined;

export function AppWindowSampleContextHeader({
  bell,
}: {
  readonly bell: Element | null;
}): JSX.Element {
  const bellRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const host = bellRef.current;
    if (!host) return;
    if (bell === null) host.replaceChildren();
    else host.replaceChildren(bell);
  }, [bell]);
  return (
    <SidebarContextHeader
      testId="sidebar-top-context-row"
      action={
        <>
          <span ref={bellRef} className="contents" />
          <TitlebarIconButton
            icon={SearchIcon}
            onClick={noop}
            aria-label="Search"
          />
        </>
      }
    >
      <SidebarContextRow
        context={PERSONAL_WORKSPACE_CONTEXT}
        organizations={NO_ORGANIZATIONS}
        onSelect={noop}
        placement="top"
        orgScoped={{
          authenticated: true,
          personalOrganizationId: null,
          creditsVisible: false,
          onOpenPath: noop,
        }}
      />
    </SidebarContextHeader>
  );
}
