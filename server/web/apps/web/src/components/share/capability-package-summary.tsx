import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import { BundleIcon } from '@canopy/ui-shared/icons/AppIcons';
import { NativeDisclosure } from '@canopy/ui-shared/primitives/Disclosure';
import {
  formatPipelinePackageExecutableFiles,
  formatPipelinePackageFileSummary,
  formatPipelinePackageSteps,
  pipelinePackageKindLabel,
  pipelinePackageRequirementKindLabel,
  AUTOMATION_PACKAGE_DEFINITION_ONLY_WARNING,
  PIPELINE_PACKAGE_DEFINITION_ONLY_WARNING,
  PIPELINE_PACKAGE_EMPTY_DEPENDENCIES,
  PIPELINE_PACKAGE_INCLUDED_HEADING,
  PIPELINE_PACKAGE_NO_CREDENTIALS_NOTE,
  PIPELINE_PACKAGE_NOT_INCLUDED_HEADING,
  PIPELINE_PACKAGE_PUBLISHER_NOTE,
  PIPELINE_PACKAGE_SETUP_HEADING,
} from '@canopy/ui-shared/lib/pipeline-package-display';
import type { PipelinePackageSummary } from '@canopy/protocol/pipelines';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Divider, Surface } from '@canopy/ui-shared/primitives/Surface';

/**
 * Secondary package review for the anonymous pipeline and automation share
 * pages. It follows the entity's own projection and uses a native disclosure
 * so the compact summary remains accessible without client state or
 * JavaScript.
 *
 * A `definition_only` share renders the incompleteness warning instead; the
 * page must never describe such a share as self-contained.
 *
 * The `pipeline-share-*` test ids are shared across both entities on purpose:
 * this is one component with one rendered shape, and cross-entity reuse of
 * the ids keeps the existing automation-free selectors stable.
 */

interface CapabilityPackageSummarySectionProps {
  /**
   * Which capability owns this package. Drives exactly two things: the
   * definition-only warning copy, and whether per-resource step attribution
   * renders. Every automation resource binds to one synthetic
   * `automation.action` step, so the attribution line would read "Used by
   * automation.action" and tell the reader nothing. A skill binds to itself
   * and has no steps at all.
   *
   * A skill page lists what the skill requires above its body for every
   * share, including ones published before packages existed, so this section
   * leaves the setup requirements to it rather than listing them twice. A
   * collection page does the same: its contents list names what to set up.
   */
  entity:
    | 'pipeline'
    | 'automation'
    | 'skill'
    | 'agent'
    | 'blueprint'
    | 'collection';
  distributionMode: 'package' | 'definition_only';
  summary?: PipelinePackageSummary;
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

function packageDisclosureSummary(
  summary: PipelinePackageSummary,
  showSetupRequirements: boolean,
): string {
  return [
    countLabel(
      summary.resources.length,
      'included dependency',
      'included dependencies',
    ),
    ...(showSetupRequirements
      ? [
          countLabel(
            summary.environmentRequirements.length,
            'setup requirement',
            'setup requirements',
          ),
        ]
      : []),
    formatPipelinePackageFileSummary(summary.totalFiles, summary.totalBytes),
  ].join(' · ');
}

export function CapabilityPackageSummarySection({
  entity,
  distributionMode,
  summary,
}: CapabilityPackageSummarySectionProps): JSX.Element {
  const showStepAttribution = entity === 'pipeline';
  const showSetupRequirements = entity !== 'skill' && entity !== 'collection';
  if (distributionMode !== 'package' || !summary) {
    // A skill with nothing packaged is complete: SKILL.md is the whole share.
    // So is a collection, which is a list of references. Only a pipeline or
    // automation is missing something without its package.
    if (entity === 'skill' || entity === 'collection') return <></>;
    return (
      <div className="pt-6 empty:hidden">
        <Surface variant="base" corner="16">
          <p
            data-testid="pipeline-share-definition-only-warning"
            role="note"
            className="p-4 text-s fg-secondary sm:p-5"
          >
            {entity === 'automation'
              ? AUTOMATION_PACKAGE_DEFINITION_ONLY_WARNING
              : PIPELINE_PACKAGE_DEFINITION_ONLY_WARNING}
          </p>
        </Surface>
      </div>
    );
  }

  return (
    <div className="pt-8 flex flex-col gap-4">
      <Divider />
      <NativeDisclosure
        dataTestId="pipeline-share-package-summary"
        data-visual-priority="secondary"
        label="Dependencies"
        description={packageDisclosureSummary(summary, showSetupRequirements)}
        leadingIcon={<BundleIcon size="xs" />}
      >
        <div className="min-w-0 flex flex-col gap-4">
          <Stack gap="block">
            <Stack gap="item">
              <Heading level={2} variant="title">
                {PIPELINE_PACKAGE_INCLUDED_HEADING}
              </Heading>

              {summary.resources.length === 0 ? (
                <p className="text-s fg-secondary">
                  {PIPELINE_PACKAGE_EMPTY_DEPENDENCIES}
                </p>
              ) : (
                <Stack as="ul" gap="item">
                  {summary.resources.map((resource) => (
                    <li
                      key={resource.id}
                      data-testid="pipeline-share-package-resource"
                    >
                      <p className="text-s font-medium">
                        {resource.displayName}
                      </p>
                      <p className="text-xs fg-secondary">
                        {pipelinePackageKindLabel(resource.kind)} ·{' '}
                        {resource.sourceLabel} ·{' '}
                        {formatPipelinePackageFileSummary(
                          resource.fileCount,
                          resource.totalBytes,
                        )}
                      </p>
                      {resource.executableFiles &&
                        resource.executableFiles.length > 0 && (
                          <p
                            className="text-xs fg-primary"
                            data-testid="pipeline-share-package-executable-files"
                          >
                            {formatPipelinePackageExecutableFiles(
                              resource.executableFiles,
                            )}
                          </p>
                        )}
                      {showStepAttribution &&
                        resource.affectedSteps.length > 0 && (
                          <p className="text-xs fg-secondary">
                            Used by{' '}
                            {formatPipelinePackageSteps(resource.affectedSteps)}
                          </p>
                        )}
                    </li>
                  ))}
                </Stack>
              )}
            </Stack>

            {showSetupRequirements &&
              summary.environmentRequirements.length > 0 && (
                <Stack gap="inline" data-testid="pipeline-share-setup-required">
                  <Heading level={3} variant="title">
                    {PIPELINE_PACKAGE_SETUP_HEADING}
                  </Heading>
                  <Stack as="ul" gap="item">
                    {summary.environmentRequirements.map((requirement) => (
                      <li key={requirement.id}>
                        <p className="text-s font-medium">
                          {requirement.displayName}
                          {requirement.required && (
                            <span className="pl-2 text-xs font-normal fg-secondary">
                              Required
                            </span>
                          )}
                        </p>
                        <p className="text-xs fg-secondary">
                          {pipelinePackageRequirementKindLabel(
                            requirement.kind,
                          )}{' '}
                          · {requirement.setupHint}
                        </p>
                        {showStepAttribution &&
                          requirement.affectedSteps.length > 0 && (
                            <p className="text-xs fg-secondary">
                              Affects{' '}
                              {formatPipelinePackageSteps(
                                requirement.affectedSteps,
                              )}
                            </p>
                          )}
                      </li>
                    ))}
                  </Stack>
                </Stack>
              )}

            {(summary.publisherNotes?.length ?? 0) > 0 && (
              <div
                className="flex flex-col gap-2"
                data-testid="pipeline-share-publisher-notes"
              >
                <Stack gap="tight">
                  <Heading level={3} variant="title">
                    {PIPELINE_PACKAGE_NOT_INCLUDED_HEADING}
                  </Heading>

                  <p className="text-xs fg-secondary">
                    {PIPELINE_PACKAGE_PUBLISHER_NOTE}
                  </p>
                </Stack>

                <Stack as="ul" gap="inline">
                  {summary.publisherNotes?.map((note) => (
                    <li key={note.id}>
                      <p className="text-s font-medium">{note.label}</p>
                      {showStepAttribution && note.affectedSteps.length > 0 && (
                        <p className="text-xs fg-secondary">
                          Used by{' '}
                          {formatPipelinePackageSteps(note.affectedSteps)}
                        </p>
                      )}
                    </li>
                  ))}
                </Stack>
              </div>
            )}
          </Stack>
          <p className="text-s fg-secondary">
            {PIPELINE_PACKAGE_NO_CREDENTIALS_NOTE}
          </p>
        </div>
      </NativeDisclosure>
    </div>
  );
}
