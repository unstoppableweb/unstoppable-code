/**
 * Which bottom-of-page CTA band the public profile page should render.
 *
 * - `download` — signed out, or a session that is not yet `ACTIVE`.
 * - `enable-profile` — `ACTIVE` viewer with no public profile, or one hidden.
 * - `none` — `ACTIVE` viewer whose own profile is already live. Covers
 *   self-view for free: a visible profile is `enabled: true` by definition.
 *
 * Lives in `lib/` rather than beside either the route or the component so the
 * dependency graph stays one-way: the route resolver and the presentational
 * component both import it, and neither has to reach into the other.
 */
export type ProfileCtaVariant = 'download' | 'enable-profile' | 'none';
