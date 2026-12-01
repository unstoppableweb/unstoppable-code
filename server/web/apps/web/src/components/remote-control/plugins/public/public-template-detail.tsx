import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import Link from 'next/link';
import { InfoIcon } from '@canopy/ui-shared/icons/AppIcons';
import { NativeDisclosure } from '@canopy/ui-shared/primitives/Disclosure';
import {
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
  type ShareablePluginRef,
} from '@canopy/protocol';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import { InstalledShareMenu } from '@/components/share/installed-share-menu';
import { ShareEntityHeader } from '@/components/share/marketplace/share-entity-header';
import { SHARE_NOTICE_CLASS } from '@/components/share/share-cta-styles';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { uninstallWorkspaceTemplateAction } from '@/lib/marketplace/template-actions';
import type { getPublicWorkspaceTemplateShare } from '@/lib/workspace-templates/workspace-template-service';
import { AddWorkspaceTemplateCta } from '../project-templates/AddWorkspaceTemplateCta';
import { shareLanderDescription } from '@/components/share/share-lander-description';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';
import { Divider, Surface } from '@canopy/ui-shared/primitives/Surface';

export interface PublicTemplateDetailBodyProps {
  shareId: string;
  share: NonNullable<
    Awaited<ReturnType<typeof getPublicWorkspaceTemplateShare>>
  >;
  /** Whether the viewer has a session; the install action checks it again. */
  signedIn: boolean;
  /** The viewer's installed copy of this template, when they have one. */
  installedWorkspaceExternalId: string | null;
  /**
   * The resume route rejected an install because the template was edited
   * after the visitor reviewed it. Explained only to a visitor with no copy.
   */
  contentChanged: boolean;
  /** False on mobile browsers, which have no share handler to probe for. */
  desktopFirst: boolean;
  brand: Pick<WebBrandRuntime, 'internalName' | 'web'>;
}

function refSummary(ref: ShareablePluginRef): {
  key: string;
  name: string;
  kind: string;
  source: string;
} {
  const name = ref.type === 'skill' ? ref.skill_name : ref.plugin_name;
  const sourceRef = ref.type === 'skill' ? ref.source : ref.marketplace;
  const source =
    sourceRef.type === 'github'
      ? `GitHub: ${sourceRef.repo}`
      : sourceRef.type === 'codex-builtin'
        ? `Codex built in: ${sourceRef.id}`
        : `Built in: ${sourceRef.id}`;
  return {
    key: JSON.stringify(ref),
    name,
    kind: ref.type === 'skill' ? 'Skill' : 'Plugin',
    source,
  };
}

function countLabel(
  count: number,
  singular: string,
  plural: string,
): string | null {
  if (count === 0) return null;
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

/**
 * A public project template's detail: what it brings, the one install action,
 * and the audit disclosure.
 */
export function PublicTemplateDetailBody({
  shareId,
  share,
  signedIn,
  installedWorkspaceExternalId,
  contentChanged,
  desktopFirst,
  brand,
}: PublicTemplateDetailBodyProps): JSX.Element {
  const { template } = share;
  const pluginSummaries = template.plugins.map(refSummary);
  const hasCapabilities =
    template.customSkills.length > 0 || pluginSummaries.length > 0;
  const detailsSummary = [
    template.instructions ? 'Instructions' : null,
    countLabel(template.customSkills.length, 'skill', 'skills'),
    countLabel(pluginSummaries.length, 'plugin', 'plugins'),
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');

  return (
    <>
      <Stack gap="section">
        <ShareEntityHeader
          name={template.name}
          description={shareLanderDescription(
            template.description,
            'workspace',
          )}
          meta={
            share.authorUsername ? (
              <>
                Shared by{' '}
                <Link
                  href={PROFILE_PUBLIC_PATH(share.authorUsername)}
                  className="fg-accent hover:underline"
                >
                  @{share.authorUsername}
                </Link>
              </>
            ) : undefined
          }
        />

        {contentChanged && !installedWorkspaceExternalId && (
          <div>
            <ErrorBanner
              errorSource="workspace-template-content-changed-notice"
              className=""
              error={`This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} changed while you were signing in, so nothing was installed. Review it, then install.`}
              testId="workspace-template-content-changed-notice"
            />
          </div>
        )}

        {/* Next to the install action, never deferred into the disclosure
        below. One line, framed as what the visitor gets. The skills and
        plugins clause stays because a Blueprint arrives with things that
        execute, and the resume route installs with no further gesture. */}
        <p role="note" className={SHARE_NOTICE_CLASS}>
          Install it to get your own copy, set up automatically to kickstart
          your workflow.
          {hasCapabilities ? ' Skills and plugins come along.' : ''}
        </p>

        {/* ONE button, like the pipeline lander. It tries the desktop app and
        falls back to the browser install, so the visitor never has to
        answer "do I have the desktop app?" themselves. */}
        <div className="flex flex-wrap items-center gap-3">
          <AddWorkspaceTemplateCta
            shareId={shareId}
            contentHash={share.contentHash}
            signedIn={signedIn}
            installedWorkspaceExternalId={installedWorkspaceExternalId}
            scheme={brand.internalName}
            apiNamespace={brand.web.apiNamespace}
            // The mobile app has no share handler, so probing for it there only
            // buys a stall before the browser install that was always going to
            // run.
            desktopFirst={desktopFirst}
          />
          {installedWorkspaceExternalId && (
            <InstalledShareMenu
              entity="workspace"
              externalId={shareId}
              scheme={brand.internalName}
              uninstallAction={uninstallWorkspaceTemplateAction.bind(
                null,
                shareId,
              )}
            />
          )}
        </div>
      </Stack>
      {share.distributionMode === 'package' && share.package && (
        <CapabilityPackageSummarySection
          entity="blueprint"
          distributionMode="package"
          summary={share.package}
        />
      )}
      {share.skillPackages?.map((entry) => (
        <section key={entry.clientKey} data-testid="blueprint-skill-package">
          <p className="pt-5 text-xs font-medium fg-secondary">
            {template.customSkills.find(
              (skill) => skill.clientKey === entry.clientKey,
            )?.name ?? 'Custom skill'}
          </p>
          <CapabilityPackageSummarySection
            entity="skill"
            distributionMode="package"
            summary={entry.package}
          />
        </section>
      ))}

      {(hasCapabilities || template.instructions) && (
        <div className="pt-8 flex flex-col gap-4">
          <Divider />
          {/* Keep this public audit content usable without client JavaScript. */}
          <NativeDisclosure
            label="Details"
            description={detailsSummary}
            leadingIcon={<InfoIcon size="xs" />}
            dataTestId="workspace-template-details"
          >
            <Stack gap="block" className="min-w-0">
              {hasCapabilities && (
                <Stack
                  as="section"
                  gap="item"
                  aria-labelledby="workspace-template-included"
                >
                  <Heading
                    level={2}
                    variant="title"
                    id="workspace-template-included"
                  >
                    Included
                  </Heading>
                  <ul
                    className="flex flex-wrap gap-1.5"
                    data-testid="workspace-template-included-list"
                  >
                    {template.customSkills.map((skill) => (
                      <Surface
                        key={`custom:${skill.clientKey}`}
                        as="li"
                        variant="outline"
                        size="small"
                        padding="tight"
                      >
                        <div className="text-xs fg-secondary">
                          <NativeDisclosure
                            label={`Skill: ${skill.name} (custom)`}
                          >
                            <Surface variant="group" size="small">
                              <CodeBlock
                                variant="document"
                                inset="compact"
                                size="inherit"
                                wrap="words"
                                tone="inherit"
                                replay="inherit"
                                className="max-h-64"
                              >
                                {skill.rawSkill}
                              </CodeBlock>
                            </Surface>
                          </NativeDisclosure>
                        </div>
                      </Surface>
                    ))}
                    {pluginSummaries.map((item) => (
                      <Surface
                        key={item.key}
                        as="li"
                        variant="outline"
                        size="small"
                        padding="tight"
                      >
                        <div className="text-xs fg-secondary">
                          <span className="block font-medium fg-primary">
                            {item.kind}: {item.name}
                          </span>
                          <span className="block">{item.source}</span>
                        </div>
                      </Surface>
                    ))}
                  </ul>
                  <p className="text-xs fg-secondary">
                    {`GitHub items are resolved from the listed repository when you add the ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}, and compatibility is checked then.`}
                  </p>
                </Stack>
              )}

              {template.instructions && (
                <Stack
                  as="section"
                  gap="inline"
                  aria-labelledby="workspace-template-instructions"
                >
                  <Heading
                    level={3}
                    variant="title"
                    id="workspace-template-instructions"
                  >
                    Instructions
                  </Heading>
                  <Surface variant="group" size="small">
                    <CodeBlock
                      variant="document"
                      size="xs"
                      wrap="words"
                      tone="secondary"
                      replay="inherit"
                      className="max-h-96"
                      data-testid="workspace-template-instructions-preview"
                    >
                      {template.instructions}
                    </CodeBlock>
                  </Surface>
                </Stack>
              )}
            </Stack>
          </NativeDisclosure>
        </div>
      )}
    </>
  );
}
