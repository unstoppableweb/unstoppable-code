import type { JSX, SVGProps } from 'react';

type IssueStatusIconProps = SVGProps<SVGSVGElement> & {
  readonly exactSize?: boolean;
  readonly size?: 'sm';
};

const RING = { cx: 8, cy: 8, r: 6.25, strokeWidth: 1.5 } as const;

function StatusSvg({
  exactSize,
  size,
  children,
  ...props
}: IssueStatusIconProps): JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      data-icon-size={exactSize ? 'exact' : size}
      {...props}
    >
      {children}
    </svg>
  );
}

function piePath(fraction: number): string {
  const radius = 3.5;
  const angle = fraction * 2 * Math.PI;
  const x = 8 + radius * Math.sin(angle);
  const y = 8 - radius * Math.cos(angle);
  const largeArc = fraction > 0.5 ? 1 : 0;
  return `M8 8V${8 - radius}A${radius} ${radius} 0 ${largeArc} 1 ${x.toFixed(3)} ${y.toFixed(3)}Z`;
}

export function IssueBacklogIcon(props: IssueStatusIconProps): JSX.Element {
  return (
    <StatusSvg {...props}>
      <circle {...RING} stroke="currentColor" strokeDasharray="2.2 1.73" />
    </StatusSvg>
  );
}

export function IssueTodoIcon(props: IssueStatusIconProps): JSX.Element {
  return (
    <StatusSvg {...props}>
      <circle {...RING} stroke="currentColor" />
    </StatusSvg>
  );
}

export function IssueInProgressIcon(props: IssueStatusIconProps): JSX.Element {
  return (
    <StatusSvg {...props}>
      <circle {...RING} stroke="currentColor" />
      <path d={piePath(0.5)} fill="currentColor" />
    </StatusSvg>
  );
}

export function IssueInReviewIcon(props: IssueStatusIconProps): JSX.Element {
  return (
    <StatusSvg {...props}>
      <circle {...RING} stroke="currentColor" />
      <path d={piePath(0.75)} fill="currentColor" />
    </StatusSvg>
  );
}

const DISC = 'M1 8a7 7 0 1 0 14 0a7 7 0 1 0-14 0Z';

function CutDisc({
  mark,
  ...props
}: IssueStatusIconProps & { readonly mark: string }): JSX.Element {
  return (
    <StatusSvg {...props}>
      <path d={`${DISC}${mark}`} fill="currentColor" fillRule="evenodd" />
    </StatusSvg>
  );
}

export function IssueDoneIcon(props: IssueStatusIconProps): JSX.Element {
  return (
    <CutDisc
      {...props}
      mark="M4.4 8.46 7.12 11.19 11.61 6.27 10.5 5.26 7.08 9.01 5.46 7.4Z"
    />
  );
}

export function IssueCanceledIcon(props: IssueStatusIconProps): JSX.Element {
  return (
    <CutDisc
      {...props}
      mark="M6 11.06 8 9.06 10 11.06 11.06 10 9.06 8 11.06 6 10 4.94 8 6.94 6 4.94 4.94 6 6.94 8 4.94 10Z"
    />
  );
}
