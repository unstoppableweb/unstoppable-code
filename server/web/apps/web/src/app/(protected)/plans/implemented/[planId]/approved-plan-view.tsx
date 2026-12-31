import type { JSX } from 'react';
import type { ApprovedPlanDetail } from '@canopy/protocol/plans';
import {
  DocumentProse,
  ServerMarkdown as Markdown,
  markdownOptions,
  type MarkdownOverrides,
} from '@canopy/ui-shared/components/Markdown';
import { formatApprovedPlanMeta } from '@/lib/plans/plan-display';
import { MemberAvatar } from '@/components/team/MemberAvatar';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

const APPROVED_PLAN_MARKDOWN_COMPONENTS: MarkdownOverrides = {
  a({ children }): JSX.Element {
    return <span>{children}</span>;
  },
};
const APPROVED_PLAN_MARKDOWN_OPTIONS = markdownOptions(
  APPROVED_PLAN_MARKDOWN_COMPONENTS,
);

interface ApprovedPlanViewProps {
  detail: ApprovedPlanDetail;
}

export function ApprovedPlanView({
  detail,
}: ApprovedPlanViewProps): JSX.Element {
  const meta = formatApprovedPlanMeta(detail);

  return (
    <div
      className="mx-auto flex max-w-3xl flex-col gap-6 p-6"
      data-testid="approved-plan-view"
    >
      <PageHeader
        title={detail.title}
        inset="none"
        description={
          <div
            className="flex items-center gap-2"
            data-testid="approved-plan-byline"
          >
            <MemberAvatar
              name={detail.author.name}
              image={detail.author.image}
              size="md"
            />
            <div className="min-w-0 text-s">
              <span className="font-medium fg-primary">
                {detail.author.name || 'Unknown member'}
              </span>
              {meta.length > 0 && (
                <span className="fg-secondary">
                  {' · '}
                  {meta.join(' · ')}
                </span>
              )}
            </div>
          </div>
        }
      />

      <Surface as="section" variant="base" corner="16" padding="default">
        {detail.content.trim().length > 0 ? (
          <DocumentProse data-testid="approved-plan-content">
            <Markdown options={APPROVED_PLAN_MARKDOWN_OPTIONS}>
              {detail.content}
            </Markdown>
          </DocumentProse>
        ) : (
          <p className="text-s fg-secondary" data-testid="approved-plan-empty">
            This plan&apos;s content isn&apos;t available to view.
          </p>
        )}
      </Surface>
    </div>
  );
}
