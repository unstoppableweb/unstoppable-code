'use client';
import { Dot, TextLink } from '@canopy/ui-shared/components';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { SidebarAdditionalProject } from '@canopy/ui-app';
import { buildDesktopPrivacySettingsDeepLink } from '@canopy/protocol';
import { Notice } from '@canopy/ui-shared';
import { useBrand } from '@/components/brand-provider';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { useFirstScreen } from '@/components/first-screen/first-screen';
import { PERSONAL_CATALOG_PATH } from '@/lib/first-screen/first-screen-paths';
import { firstScreenOrFetch } from '@/lib/first-screen/first-screen-response';
import {
  isPersonalCatalogProject,
  type PersonalCatalogProject,
} from '@/lib/tracked-workspaces/personal-catalog-view';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import { createVisibilityAwarePoll } from './visibility-aware-poll';

function EnrollmentHint(): JSX.Element {
  const brand = useBrand();
  const settings = isMobileUserAgent(window.navigator.userAgent) ? (
    'Privacy settings'
  ) : (
    <TextLink href={buildDesktopPrivacySettingsDeepLink(brand.internalName)}>
      Privacy settings
    </TextLink>
  );
  return (
    <p
      className="px-3 py-2 text-xs fg-secondary"
      data-testid="personal-catalog-hint"
    >
      Missing a project? Turn on Personal projects on the web in desktop{' '}
      {settings}.
    </p>
  );
}

export function PersonalCatalogRows({
  children,
  listsOtherProjects = false,
  enabled = true,
}: {
  enabled?: boolean;
  listsOtherProjects?: boolean;
  children?: (
    projects: readonly SidebarAdditionalProject[],
    footer: ReactNode,
  ) => JSX.Element;
}): JSX.Element {
  const [projects, setProjects] = useState<PersonalCatalogProject[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const firstScreen = useFirstScreen();
  const firstScreenRequest = useRef(firstScreen);
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const poll = createVisibilityAwarePoll(async (): Promise<void> => {
      try {
        const primed = firstScreenRequest.current?.take(PERSONAL_CATALOG_PATH);
        firstScreenRequest.current = null;
        const response = await firstScreenOrFetch(primed, () =>
          fetchBackendUrl(PERSONAL_CATALOG_PATH, {
            signal: controller.signal,
            cache: 'no-store',
          }),
        );
        if (!response.ok) throw new Error('Catalog unavailable');
        const body: unknown = await response.json();
        if (
          typeof body !== 'object' ||
          body === null ||
          !('projects' in body) ||
          !Array.isArray(body.projects) ||
          !body.projects.every(isPersonalCatalogProject)
        )
          throw new Error('Invalid catalog');
        if (!controller.signal.aborted) {
          setProjects(body.projects);
          setLoaded(true);
          setError(false);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }, 30_000);
    poll.start();
    return (): void => {
      controller.abort();
      poll.stop();
    };
  }, [enabled]);
  const footer = !enabled ? null : error ? (
    <Notice>
      Couldn&apos;t load your web projects. Check your connection.
    </Notice>
  ) : loaded && projects.length === 0 && !listsOtherProjects ? (
    <EnrollmentHint />
  ) : null;
  const rows = (enabled ? projects : []).map(
    (project): SidebarAdditionalProject => ({
      localId: `personal-catalog:${project.id}`,
      node: (
        <div
          key={project.id}
          className="flex flex-col gap-1 px-3 py-2"
          data-testid={`personal-catalog-${project.id}`}
        >
          <span className="truncate text-s fg-primary" title={project.name}>
            {project.name}
          </span>
          <span className="flex items-center gap-1.5 text-xs fg-secondary">
            <Dot tone={project.online ? 'success' : 'filter'} />
            <span>
              {project.online ? 'Online' : 'Offline'} · Updated{' '}
              <time
                dateTime={project.updatedAt}
                title={new Date(project.updatedAt).toLocaleString()}
              >
                {formatRelativeTime(project.updatedAt)}
              </time>
            </span>
          </span>
        </div>
      ),
    }),
  );
  if (children) return children(rows, footer);
  return (
    <div data-testid="personal-catalog-rows" className="flex flex-col gap-3">
      {footer}
      {rows.map((row) => row.node)}
    </div>
  );
}
