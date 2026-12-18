/**
 * The raised card the sidebar's status prompts share (update, sign-in
 * repair, resume queue, clone progress). Hover washes the card with `bg-subtle`
 * instead of replacing it, so the control keeps its surface.
 */
export const SIDEBAR_STATUS_SURFACE_CLASSNAME =
  'bg-quaternary fg-primary shadow-md';

/**
 * Split rows (a primary action plus a trailing icon button): only hovering or
 * focusing the primary action washes the row, so the trailing button
 * highlights only itself.
 */
export const SIDEBAR_STATUS_SPLIT_HOVER_WASH_CLASSNAME =
  'has-[[data-banner-primary]:hover]:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))] has-[[data-banner-primary]:focus-visible]:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]';

export const SIDEBAR_STATUS_HOVER_WASH_CLASSNAME =
  'hover:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))] focus-visible:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]';
