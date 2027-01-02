import React, { type JSX } from 'react';
import { AppIconBase, type AppIconBaseProps } from './AppIconBase';

export const IconShimmer = /* @__PURE__ */ React.memo(function IconShimmer(
  props: AppIconBaseProps,
): JSX.Element {
  return (
    <AppIconBase
      {...props}
      viewBox="0 0 24 24"
      artworkFamily="lucide"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      data-glyph="IconShimmer"
    >
      <path d="M12 3c0 2.6-1.2 3.9-3.1 4.9l-2.8 1.6C4.2 10.6 4 11.6 4 13" />
      <path d="M16 7c0 2.6-1.2 3.9-3.1 4.9l-2.8 1.6C8.2 14.6 8 15.6 8 17" />
      <path d="M20 11c0 2.6-1.2 3.9-3.1 4.9l-2.8 1.6C12.2 18.6 12 19.6 12 21" />
    </AppIconBase>
  );
});

export const IconMergeQueue = /* @__PURE__ */ React.memo(
  function IconMergeQueue(props: AppIconBaseProps): JSX.Element {
    return (
      <AppIconBase
        {...props}
        viewBox="0 0 24 24"
        artworkFamily="lucide"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        data-glyph="IconMergeQueue"
      >
        <path d="M6 4h.01" strokeWidth={3.5} />
        <path d="M11 8h.01" strokeWidth={3.5} />
        <path d="M6 9v6" />
        <circle cx="6" cy="18" r="3" />
        <circle cx="18" cy="13" r="3" />
      </AppIconBase>
    );
  },
);

function centralGlyph(
  name: string,
  artwork: JSX.Element,
): React.NamedExoticComponent<AppIconBaseProps> {
  function Glyph(props: AppIconBaseProps): JSX.Element {
    return (
      <AppIconBase {...props} fill="none" data-glyph={name}>
        {artwork}
      </AppIconBase>
    );
  }
  Glyph.displayName = name;
  return React.memo(Glyph);
}

export const IconOtherProviders = /* @__PURE__ */ centralGlyph(
  'IconOtherProviders',
  <g
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 13C12.5523 13 13 12.5523 13 12C13 11.4477 12.5523 11 12 11C11.4477 11 11 11.4477 11 12C11 12.5523 11.4477 13 12 13Z" />
    <path d="M20 13C20.5523 13 21 12.5523 21 12C21 11.4477 20.5523 11 20 11C19.4477 11 19 11.4477 19 12C19 12.5523 19.4477 13 20 13Z" />
    <path d="M4 13C4.55228 13 5 12.5523 5 12C5 11.4477 4.55228 11 4 11C3.44772 11 3 11.4477 3 12C3 12.5523 3.44772 13 4 13Z" />
  </g>,
);

export const IconProjectGit = /* @__PURE__ */ centralGlyph(
  'IconProjectGit',
  <g
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M6 21C7.65685 21 9 19.6569 9 18C9 16.3431 7.65685 15 6 15C4.34315 15 3 16.3431 3 18C3 19.6569 4.34315 21 6 21Z" />
    <path d="M18 9C19.6569 9 21 7.65685 21 6C21 4.34315 19.6569 3 18 3C16.3431 3 15 4.34315 15 6C15 7.65685 16.3431 9 18 9Z" />
    <path d="M6 3.5V15" />
    <path d="M15 6C10.0294 6 6 10.0294 6 15" />
  </g>,
);

export const IconProjectMemory = /* @__PURE__ */ centralGlyph(
  'IconProjectMemory',
  <g
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M5 13C5 11.3431 6.34315 10 8 10H16C17.6569 10 19 11.3431 19 13V18C19 19.6569 17.6569 21 16 21H8C6.34315 21 5 19.6569 5 18V13Z" />
    <path d="M16 9.5V7C16 4.79086 14.2091 3 12 3C9.79086 3 8 4.79086 8 7V9.5" />
    <path d="M12 14V17" />
  </g>,
);

export const IconResourceAgent = /* @__PURE__ */ centralGlyph(
  'IconResourceAgent',
  <path
    d="M9 10C9 10.2761 8.77614 10.5 8.5 10.5C8.22386 10.5 8 10.2761 8 10M9 10C9 9.72386 8.77614 9.5 8.5 9.5C8.22386 9.5 8 9.72386 8 10M9 10H8M16 10C16 10.2761 15.7761 10.5 15.5 10.5C15.2239 10.5 15 10.2761 15 10M16 10C16 9.72386 15.7761 9.5 15.5 9.5C15.2239 9.5 15 9.72386 15 10M16 10H15M12 5V3M3.5 9C2.94772 9 2.5 9.44772 2.5 10C2.5 10.5523 2.94772 11 3.5 11M20.5 9C21.0523 9 21.5 9.44772 21.5 10C21.5 10.5523 21.0523 11 20.5 11M10 14.5H14M3.5 16V8C3.5 6.34315 4.84315 5 6.5 5H17.5C19.1569 5 20.5 6.34315 20.5 8V16C20.5 17.6569 19.1569 19 17.5 19H6.5C4.84315 19 3.5 17.6569 3.5 16Z"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  />,
);

export const IconResourceAppProcesses = /* @__PURE__ */ centralGlyph(
  'IconResourceAppProcesses',
  <>
    <path
      d="M17 4H14V10H20V7C20 5.34315 18.6569 4 17 4Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M10 20V8H7C5.34315 8 4 9.34315 4 11V14M4 14H16V17C16 18.6569 14.6569 20 13 20H7C5.34315 20 4 18.6569 4 17V14Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </>,
);

export const IconResourceBackgroundTab = /* @__PURE__ */ centralGlyph(
  'IconResourceBackgroundTab',
  <>
    <path
      d="M18 5H6C4.34315 5 3 6.34315 3 8V16C3 17.6569 4.34315 19 6 19H18C19.6569 19 21 17.6569 21 16V8C21 6.34315 19.6569 5 18 5Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M6.5 8.5L10.5 8.5"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M17 8.5H17.5"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M13.5 8.5H14"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </>,
);

export const IconResourceBrowser = /* @__PURE__ */ centralGlyph(
  'IconResourceBrowser',
  <>
    <path
      d="M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="square"
    />
    <path
      d="M12 21C10.067 21 8.5 16.9706 8.5 12C8.5 7.02944 10.067 3 12 3C13.933 3 15.5 7.02944 15.5 12C15.5 16.9706 13.933 21 12 21Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="square"
    />
    <path
      d="M21 12H3"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="square"
    />
  </>,
);

export const IconResourceGpu = /* @__PURE__ */ centralGlyph(
  'IconResourceGpu',
  <path
    d="M8 5.5V4M12 5.5V4M16 5.5V4M8 20V18.5M12 20V18.5M16 20V18.5M9 15H15C15.5523 15 16 14.5523 16 14V10C16 9.44772 15.5523 9 15 9H9C8.44772 9 8 9.44772 8 10V14C8 14.5523 8.44772 15 9 15ZM7 20H17C18.6569 20 20 18.6569 20 17V7C20 5.34315 18.6569 4 17 4H7C5.34315 4 4 5.34315 4 7V17C4 18.6569 5.34315 20 7 20Z"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  />,
);

export const IconResourceGraph = /* @__PURE__ */ centralGlyph(
  'IconResourceGraph',
  <>
    <path
      d="M5 4V14.5C5 16.1569 6.34315 17.5 8 17.5H14"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M14 9.5H8C6.34315 9.5 5 8.15685 5 6.5V4"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle
      cx="16.5"
      cy="17.5"
      r="2.5"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle
      cx="16.5"
      cy="9.5"
      r="2.5"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </>,
);

export const IconResourceMain = /* @__PURE__ */ centralGlyph(
  'IconResourceMain',
  <>
    <path
      d="M4 7C4 8.65685 5.34315 10 7 10C8.65685 10 10 8.65685 10 7C10 5.34315 8.65685 4 7 4C5.34315 4 4 5.34315 4 7Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M4 17C4 18.6569 5.34315 20 7 20C8.65685 20 10 18.6569 10 17C10 15.3431 8.65685 14 7 14C5.34315 14 4 15.3431 4 17Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M14 7C14 8.65685 15.3431 10 17 10C18.6569 10 20 8.65685 20 7C20 5.34315 18.6569 4 17 4C15.3431 4 14 5.34315 14 7Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M14 17C14 18.6569 15.3431 20 17 20C18.6569 20 20 18.6569 20 17C20 15.3431 18.6569 14 17 14C15.3431 14 14 15.3431 14 17Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </>,
);

export const IconResourceRenderer = /* @__PURE__ */ centralGlyph(
  'IconResourceRenderer',
  <>
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M11.3161 3.18487C11.7576 3.02432 12.2416 3.02431 12.6831 3.18487L20.7569 6.1208C22.5123 6.75911 22.5123 9.24166 20.7569 9.87998L12.6831 12.8159C12.2416 12.9765 11.7576 12.9765 11.3161 12.8159L3.2423 9.87998C1.48695 9.24167 1.48693 6.75912 3.24229 6.1208L11.3161 3.18487ZM20.0734 8.00039L11.9996 5.06445L3.92578 8.00039L11.9996 10.9363L20.0734 8.00039Z"
      fill="currentColor"
    />
    <path
      d="M20.7569 13.88L12.6831 16.8159C12.2416 16.9765 11.7576 16.9765 11.3161 16.8159L3.2423 13.88C2.10327 13.4658 1.70334 12.2751 2.04252 11.3156L11.9996 14.9363L21.9567 11.3156C22.2959 12.2751 21.896 13.4658 20.7569 13.88Z"
      fill="currentColor"
    />
    <path
      d="M20.7569 17.88L12.6831 20.8159C12.2416 20.9765 11.7576 20.9765 11.3161 20.8159L3.2423 17.88C2.10327 17.4658 1.70334 16.2751 2.04252 15.3156L11.9996 18.9363L21.9567 15.3156C22.2959 16.2751 21.896 17.4658 20.7569 17.88Z"
      fill="currentColor"
    />
  </>,
);

export const IconResourceService = /* @__PURE__ */ centralGlyph(
  'IconResourceService',
  <>
    <path
      d="M3 8C3 6.34315 4.34315 5 6 5H18C19.6569 5 21 6.34315 21 8V12H3V8Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="square"
    />
    <path
      d="M3 12H21V16C21 17.6569 19.6569 19 18 19H6C4.34315 19 3 17.6569 3 16V12Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="square"
    />
    <path
      d="M6.5 14.625C6.98325 14.625 7.375 15.0168 7.375 15.5C7.375 15.9832 6.98325 16.375 6.5 16.375C6.01675 16.375 5.625 15.9832 5.625 15.5C5.625 15.0168 6.01675 14.625 6.5 14.625ZM6.5 7.625C6.98325 7.625 7.375 8.01675 7.375 8.5C7.375 8.98325 6.98325 9.375 6.5 9.375C6.01675 9.375 5.625 8.98325 5.625 8.5C5.625 8.01675 6.01675 7.625 6.5 7.625Z"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth={0.75}
    />
  </>,
);

export const IconResourceTerminal = /* @__PURE__ */ centralGlyph(
  'IconResourceTerminal',
  <path
    d="M5 7L9.29289 11.2929C9.68342 11.6834 9.68342 12.3166 9.29289 12.7071L5 17M13 17H19"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  />,
);

export const IconResourceUtility = /* @__PURE__ */ centralGlyph(
  'IconResourceUtility',
  <>
    <path
      d="M3 11H21V17C21 18.6569 19.6569 20 18 20H6C4.34315 20 3 18.6569 3 17V11Z"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M13 11V4C13 3.44772 13.4477 3 14 3H18C18.5523 3 19 3.44772 19 4V11"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M13.0039 7H15.0039"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M5.00391 11V6.55234C5.00391 5.87113 5.23575 5.2102 5.6613 4.67826L6.69156 3.39043C6.88898 3.14366 7.18788 3 7.50391 3C7.81994 3 8.11883 3.14366 8.31625 3.39043L9.34651 4.67826C9.77206 5.2102 10.0039 5.87113 10.0039 6.55234V11"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </>,
);
