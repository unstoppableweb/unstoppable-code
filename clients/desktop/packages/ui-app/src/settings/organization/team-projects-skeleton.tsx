'use client';

import type { JSX } from 'react';
import {
  PageSearchField,
  PageSearchRow,
  Skeleton,
} from '@canopy/ui-shared/components';
import { SETTINGS_GROUP_SURFACE_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import {
  ORG_PROJECT_ROW_COLUMNS_CLASS,
  OrgProjectRow,
} from '../../org-projects/OrgProjectRow';

/** One sample project for the loading state: plain, of the loaded shape. */
function sampleProject(id: string, name: string): OrgProjectSummary {
  return {
    id,
    organizationId: null,
    name,
    description: null,
    kind: 'CODE',
    purpose: 'project',
    visibility: 'organization',
    memberOwned: false,
    location: 'LOCAL',
    repository: {
      provider: 'github',
      host: 'github.com',
      owner: 'sample',
      name,
      providerRepoId: null,
      defaultBranch: 'main',
      verification: 'VERIFIED',
    },
    state: 'ACTIVE',
    revision: 1,
    authorizationVersion: 1,
    defaultListed: true,
    preference: 'FOLLOW_DEFAULTS',
    listed: true,
    capabilities: { administer: false, manageCloud: false, use: true },
    instance: null,
  };
}

const SAMPLE_PROJECTS: readonly OrgProjectSummary[] = [
  sampleProject('sample-project-1', 'project'),
  sampleProject('sample-project-2', 'another'),
  sampleProject('sample-project-3', 'third'),
];

const noop = (): void => undefined;

/**
 * The project list while it loads: the search row, the count and the real
 * rows with sample projects inside `Skeleton`, so skullet measures them into
 * bars where the loaded list draws them.
 */
export function ProjectListSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading projects"
      testId="settings-skeleton-list"
      className="w-full"
    >
      <div className="flex flex-col gap-3">
        <PageSearchRow>
          <PageSearchField
            aria-label="Search projects"
            placeholder="Search projects"
            value=""
            onValueChange={noop}
          />
        </PageSearchRow>
        <p className="text-s fg-secondary">{SAMPLE_PROJECTS.length} projects</p>
        <div
          className={`${ORG_PROJECT_ROW_COLUMNS_CLASS} divide-y ${SETTINGS_GROUP_SURFACE_CLASS}`}
        >
          {SAMPLE_PROJECTS.map(
            (project): JSX.Element => (
              <OrgProjectRow
                key={project.id}
                project={project}
                testIdPrefix="team-projects"
                columns
                description={`sample/${project.name}`}
              />
            ),
          )}
        </div>
      </div>
    </Skeleton>
  );
}

/**
 * The Projects page body while its data loads: the section and list
 * wrappers `TeamProjectsSection` draws, around the list's own skeleton.
 */
export function organizationProjectsLoadingBody(): JSX.Element {
  return (
    <section className="flex flex-col gap-6">
      <div className="flex flex-col gap-6">
        <ProjectListSkeleton />
      </div>
    </section>
  );
}
