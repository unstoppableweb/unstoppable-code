/**
 * Bounds every resizable panel shares. Hook-free so the server root layout can
 * read them (its pre-paint rail width script applies the floor); the resize
 * hook re-exports them.
 */
export const PANEL_RESIZE_MIN_PX = 200;
export const PANEL_RESIZE_MAX_FRACTION = 0.5;
