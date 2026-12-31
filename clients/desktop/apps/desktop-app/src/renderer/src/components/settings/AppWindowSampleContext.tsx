import { useLayoutEffect, useRef, type JSX } from 'react';
import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import { SidebarContextRow } from '@canopy/ui-app';
import { SidebarContextHeader } from '@canopy/ui-app/sidebar';
import { TitlebarIconButton } from '@canopy/ui-shared/components';
import { SearchIcon } from '@canopy/ui-shared/icons/AppIcons';

/** The preview belongs to no organization: its switcher reads Personal. */
const NO_ORGANIZATIONS = [] as const;

const noop = (): void => undefined;

/**
 * The Personal/organization switcher at the head of the preview's sidebar,
 * as the app draws it above New task: the app's own row on Personal, with
 * Search beside it. The real sidebar shows the switcher only to a signed-in
 * account, and names that account's organization; the preview shows it to
 * everyone and always reads Personal, never a real or made-up organization
 * (Daniil, 2026-11-26). The preview is inert, so the row opens nothing.
 *
 * `bell` is the real sidebar's Activity bell, copied: it sits beside Search
 * here, where the app puts it while the switcher shows.
 */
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
