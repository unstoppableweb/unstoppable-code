import type { JSX, ReactNode, Ref } from 'react';
import { BackIcon } from '../icons/AppIcons';
import { Button } from './Button';
import { Stack } from './Stack';

export interface PageHeaderBack {
  readonly label: string;
  readonly onClick: () => void;
  readonly testId?: string;
}

export interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  headingLevel?: 'h1' | 'h2';
  back?: PageHeaderBack;
  badge?: ReactNode;
  actions?: ReactNode;
  reserveActions?: boolean;
  tabs?: ReactNode;
  inset?: 'page' | 'none';
  headingRef?: Ref<HTMLHeadingElement>;
  titleTestId?: string;
  className?: string;
}

export function PageHeader({
  title,
  description,
  headingLevel = 'h1',
  back,
  badge,
  actions,
  reserveActions = false,
  tabs,
  inset = 'page',
  headingRef,
  titleTestId = 'page-header-title',
  className,
}: PageHeaderProps): JSX.Element {
  const HeadingTag = headingLevel;
  const showActions = actions !== undefined || reserveActions;
  return (
    <header
      className={`min-w-0${inset === 'page' ? ' pt-12' : ''}${
        className ? ` ${className}` : ''
      }`}
      data-testid="page-header"
      data-inset={inset}
    >
      <Stack gap="group">
        <Stack gap="inline">
          {back ? (
            <Button
              variant="ghost"
              size="compact"
              onClick={back.onClick}
              data-testid={back.testId ?? 'page-header-back'}
              className="-ml-3 self-start"
            >
              <BackIcon size="sm" aria-hidden="true" />
              {back.label}
            </Button>
          ) : null}
          <Stack gap="tight">
            <div className="flex min-h-7 items-center gap-2">
              <HeadingTag
                ref={headingRef}
                tabIndex={headingRef ? -1 : undefined}
                className="min-w-0 text-xl font-medium text-balance break-words fg-primary outline-none"
                data-testid={titleTestId}
              >
                {title}
              </HeadingTag>
              {badge ? (
                <span
                  className="flex shrink-0 items-center gap-1.5 text-xs fg-tertiary"
                  data-testid="page-header-badge"
                >
                  {badge}
                </span>
              ) : null}
              {showActions ? (
                <div
                  className="ml-auto flex min-h-7 shrink-0 items-center gap-2"
                  data-testid="page-header-actions"
                >
                  {actions}
                </div>
              ) : null}
            </div>
            {description ? (
              <div
                className="line-clamp-2 max-w-160 text-s text-pretty fg-tertiary"
                data-testid="page-header-description"
              >
                {description}
              </div>
            ) : null}
          </Stack>
        </Stack>
        {tabs ? <div data-testid="page-header-tabs">{tabs}</div> : null}
      </Stack>
    </header>
  );
}
