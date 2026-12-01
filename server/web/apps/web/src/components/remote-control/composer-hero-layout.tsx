'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Fragment, isValidElement } from 'react';
import type { JSX, ReactNode } from 'react';
import { ComposerHeroFrame, useLayoutTier } from '@canopy/ui-shared/components';

/**
 * The centred composer-hero rectangle, shared by every surface the guest
 * `/chat` handoff passes through.
 *
 * The defect this exists to remove: the composer — the one control the visitor
 * is aiming at — used to move vertically several times between the landing page
 * and the live chat, because its centring rectangle was computed differently on
 * each surface. The pre-navigation document shrank the region from the BOTTOM
 * with an in-flow legal footer; the post-navigation document shrank it from the
 * TOP with a 44px guest Sign-in row (since reduced to an empty spacer of the
 * same height, because `/chat` has no page header). Same visual intent, two
 * different rectangles, ~40px of travel at the exact instant of the send.
 *
 * The fix is to stop centring against "whatever is left over" and centre
 * against a rectangle that is identical everywhere:
 *
 *     frameHeight − 44 (chrome row) − (2 × 56) (reserved band)
 *
 * Every surface reserves the same bands whether or not it fills them, so the
 * centred column sits at the same place in the frame on all of them. Nothing
 * conditional is allowed into the centring flow: status rows hang out of flow;
 * the footnote sits in its own band below the scroll section.
 *
 * The final move — centred hero to bottom-pinned transcript composer — is
 * intentional and stays. Everything before it is pixel-locked.
 */
/**
 * Does this node actually render anything?
 *
 * `status ? … : …` is not the same question, and the difference shipped a bug.
 * Every consumer passes a fragment wrapping conditional rows —
 * `status={<>{sending && <X/>}{error ? <Y/> : null}</>}` — and a fragment
 * element is a non-null object, so it is truthy in every state including the
 * one where none of its children render. A truthiness check therefore never
 * omitted the padding it was added to omit, and the test that claimed it did
 * passed only because it omitted `status` entirely, a shape no call site
 * produces.
 *
 * `Children.toArray` does not help either: it treats a fragment as one child
 * rather than flattening it. So this recurses through fragments and arrays and
 * asks the real question.
 */
function hasRenderableContent(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some((child): boolean => hasRenderableContent(child));
  }
  if (typeof node === 'string') return node.trim().length > 0;
  if (typeof node === 'number') return true;
  if (isValidElement<{ children?: ReactNode }>(node)) {
    // Only a fragment is transparent. Any other element renders something,
    // even if that something is empty — it still occupies the box.
    //
    // KNOWN LIMIT: a component that returns `null` from its own render (a
    // future `<StatusRow />` that decides internally it has nothing to say)
    // reads as content here, because nothing outside React's renderer can know
    // that without rendering it. That over-pads by 20px rather than
    // under-padding, which is the safe direction — the bug this replaced was
    // padding that never went away. If a consumer ever needs that case, have it
    // pass `undefined` rather than a self-nulling element. The `heroActions`
    // slot is the one place a self-nulling component IS passed today, and it
    // is guarded differently: the slot collapses with `empty:hidden` once the
    // DOM confirms nothing rendered (see the render site), which is the check
    // this function cannot make.
    return node.type === Fragment
      ? hasRenderableContent(node.props.children)
      : true;
  }
  return true;
}

export interface ComposerHeroLayoutProps {
  /** Test id for the hero `<section>` itself. */
  readonly testId: string;
  /** Test id for the `h1`. */
  readonly headingTestId: string;
  readonly heading: ReactNode;
  /** Host-owned notice rendered immediately above the composer. */
  readonly composerNotice?: ReactNode;
  readonly composer: ReactNode;
  /**
   * Host content shown in the composer's place: the billing setup gate while
   * no source can pay for the next chat. It drops the notice, accessory and
   * status that belong to the composer. The host keeps the draft, so the
   * composer remounts with it when this clears.
   */
  readonly composerReplacement?: ReactNode;
  /**
   * Hangs from the composer's bottom edge: the New Task MCP sign-in strip. On
   * tablet and desktop it is out of the flow that places the composer and
   * pushes the hero actions down instead; on phone it is in the column. The
   * status region hangs below it.
   */
  readonly composerAccessory?: ReactNode;
  /**
   * Progress / error rows. Rendered OUT OF FLOW, hung off the composer's own
   * bottom edge, so no status can push the centred column.
   */
  readonly status?: ReactNode;
  readonly statusTestId?: string;
  /**
   * Legal / consent copy. Rendered IN FLOW in the consent band below the
   * scroll section. The band is reserved whether or not this renders, so it
   * cannot shrink the centring region.
   */
  readonly footnote?: ReactNode;
  /**
   * Non-layout children: draft flushers, `fixed` dialogs, decorative overlays.
   * Anything here must not participate in the centred column's flow.
   */
  readonly overlay?: ReactNode;
  /**
   * Test id for the centred column. Defaulted rather than required because it
   * is the one id here that is not caller-supplied, and two heroes on one page
   * would otherwise collide on it.
   */
  readonly centreTestId?: string;
  /**
   * Tappable entry affordances, rendered BELOW the composer.
   *
   * The guest hero fills this on phone only (the suggested-prompt rows); the
   * New Task hero passes its getting-started panel on every tier, and that
   * panel decides for itself whether it has anything to show. The order is
   * heading -> composer -> actions rather than heading -> actions -> composer,
   * matching the desktop Home surface, and for the same reason: the composer
   * is the thing the visitor is aiming at, so nothing may come between it and
   * its heading.
   *
   * IT IS SUPPRESSED WHILE `status` HAS CONTENT. The status region hangs out
   * of flow off the composer's bottom edge (see below), which is exactly where
   * these rows sit, so a rendered error would print on top of them. Yielding
   * the space to the error is also the better read: an error is a thing to
   * act on, and suggestions competing with it would be noise at the worst
   * moment.
   *
   * IT COLLAPSES WHEN IT RENDERS NOTHING. A component passed here may resolve
   * to `null` at runtime, which no check on the prop can see; the slot hides
   * itself via `empty:hidden` so an empty panel costs the centred column
   * nothing — see the note at the render site.
   */
  readonly heroActions?: ReactNode;
  /** Test id for the hero-actions wrapper. */
  readonly heroActionsTestId?: string;
}

/**
 * The chrome row every composer-hero surface reserves above itself.
 *
 * 44px (`h-11`) is the height of `remote-control-new-task-chrome-row` (desktop) and of
 * `remote-control-mobile-topbar` (mobile). They never stack — the chrome row is
 * suppressed on mobile — so one literal covers both post-navigation cases, and
 * the guest hero reserves the same 44px pre-navigation. One constant so the
 * guest hero cannot drift from the shell it hands off to.
 *
 * MOSTLY NOTHING IS IN IT, and that is the point. Only two consumers paint
 * anything: the frameless guest hero (no rail) floats a brand mark and a
 * Sign-in pill in the corners of its row, and `remote-control-mobile-topbar` is real
 * navigation chrome. `remote-control-new-task-chrome-row` and, with the rail, the guest
 * entry's `guest-chat-entry-chrome-row` are empty and borderless — `/chat` has
 * no page header, so the row exists purely to make the composer's centring
 * rectangle identical on both documents. Do not fill it: a divider or
 * a CTA present on one side of the navigation and absent on the other is the
 * same flinch as the vertical jump, and it is exactly what this row was
 * carrying when the jump itself was fixed.
 *
 * HEIGHT ONLY — no horizontal alignment. The consumers do not agree on it (the
 * guest header spreads its two ends apart, `remote-control-mobile-topbar` pushes its
 * actions right with `ml-auto`, the spacer wants neither), and baking one in
 * would force the odd one out to cancel it with a conflicting `justify-*`
 * utility whose winner depends on Tailwind's emission order rather than on
 * anything written here. Consumers add their own `justify-*`; only the 44px is
 * shared, because only the 44px is what the composer's centring rectangle
 * depends on.
 */
/**
 * The composer's own box on tablet and desktop: what the shared frame centres.
 * Only what is inside it can move the composer.
 */
export const COMPOSER_HERO_SHELL_TEST_ID = 'composer-hero-shell';

export const COMPOSER_HERO_CHROME_ROW_CLASSNAME =
  'flex h-11 shrink-0 items-center px-2';

/**
 * The fixed app frame a composer-hero surface resolves its `h-full` against.
 *
 * `ComposerHeroLayout` deliberately sizes against its frame rather than the
 * viewport, which only holds still across the handoff if BOTH documents hand it
 * the same frame. The guest `/chat` entry frame and the portal's mobile shell
 * had this string written out twice, verbatim; a one-sided edit to either (a
 * bottom safe-area inset, a change of overflow) would silently reintroduce the
 * frame-height mismatch this component exists to remove, and nothing would fail
 * until someone measured the composer again.
 *
 * `h-[100dvh]` rather than `100vh` is the load-bearing part: on a phone the two
 * differ by the browser chrome, which was the largest single jump in the
 * handoff.
 */
export const COMPOSER_HERO_APP_FRAME_CLASSNAME =
  'box-border flex h-[100dvh] min-h-0 flex-col overflow-hidden bg-base pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] fg-primary';

export function ComposerHeroLayout({
  testId,
  headingTestId,
  heading,
  composerNotice: hostComposerNotice,
  composer: hostComposer,
  composerReplacement,
  composerAccessory: hostComposerAccessory,
  status: hostStatus,
  statusTestId,
  footnote,
  overlay,
  centreTestId = 'composer-hero-center',
  heroActions,
  heroActionsTestId = 'composer-hero-actions',
}: ComposerHeroLayoutProps): JSX.Element {
  // READ HERE, NOT TAKEN AS A PROP, and that is the pixel-lock talking. The
  // guarantee this component exists to make is that the composer does not move
  // across the guest handoff, which holds only while all three call sites
  // agree about the rhythm. A prop is an invitation for one of them to pass a
  // different value — or to forget to pass it — and nothing would fail until
  // someone measured the composer again. Reading the tier here makes the
  // agreement structural.
  const tier = useLayoutTier();
  const replaced =
    composerReplacement !== undefined && composerReplacement !== null;
  const composer = replaced ? composerReplacement : hostComposer;
  const composerNotice = replaced ? undefined : hostComposerNotice;
  const composerAccessory = replaced ? undefined : hostComposerAccessory;
  const status = replaced ? undefined : hostStatus;
  const isPhone = tier === 'phone';
  const statusHasContent = hasRenderableContent(status);
  // The page's single `h1`, matched class-for-class across every surface in
  // the handoff so the navigation does not re-lay-out the largest text.
  const headingNode = (
    <Heading
      level={1}
      variant="display"
      className="text-center"
      data-testid={headingTestId}
    >
      {heading}
    </Heading>
  );
  const actionsShown = Boolean(heroActions) && !statusHasContent;
  // The inner row takes its events back, because an error row carries a Retry.
  const statusRows = (
    <div className="pointer-events-auto flex w-full flex-col items-center gap-3">
      {status}
    </div>
  );

  return (
    // `h-full` rather than `min-h-screen`: this resolves against a fixed frame
    // on BOTH documents, which is what stops the pre-navigation surface from
    // centring against 100vh while the surface it hands off to is 100dvh.
    //
    // The wrapper owns the surface and stacks the scroll section over the
    // consent band, so the band paints the same surface and nothing that
    // scrolls can be drawn over it. `min-h-0` lets it shrink in its column
    // parent; it is not a scroll container itself.
    <Surface
      variant="tinted-panel"
      extent="parent"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {/*
        The floor lives on the CONTENT wrapper below, not here. On the section it
        was a `min-height` on a flex item inside an `overflow-hidden` 100dvh
        frame, so a short frame could not shrink it and the overflow was clipped
        with no scroll path. `chat/page.tsx` sets
        `interactiveWidget: 'resizes-content'`, so the autofocused composer's
        on-screen keyboard shrinks `dvh` directly and a landscape phone reaches
        that height. On the content wrapper the same floor is honoured, but the
        section shrinks to its frame and its own `overflow-auto` scrolls instead.
      */}
      <section
        className="relative flex h-full min-h-0 min-w-0 flex-1 overflow-auto"
        data-testid={testId}
      >
        {/*
          Wrapped, not rendered bare. `overlay` is documented as non-layout, but
          this section is a flex container, so an in-flow node passed here would
          become a flex SIBLING of the content column and squash it — changing the
          centring rectangle, which is the one thing this component exists to hold
          fixed. A prose contract cannot fail loudly; a wrapper makes it
          structural.

          Bare `absolute`, deliberately NOT `absolute inset-0` and NOT
          `pointer-events-none`:

          - `inset-0` would stretch this over the whole hero, and a stretched box
            either swallows every click meant for the composer or needs
            `pointer-events-none` to avoid it.
          - `pointer-events-none` is not free either, because it INHERITS. The
            real overlay here is `RemoteControlNewTaskView`'s pipeline dialog — a
            `fixed` scrim containing a `<select>` and buttons — and it would go
            click-through unless it re-armed itself, which pushes this
            component's implementation detail out into its callers.

          Bare `absolute` takes the node out of flow (all the contract asks) while
          shrink-wrapping to its content, so it covers nothing and intercepts
          nothing. `fixed` children are unaffected either way: `position:
          absolute` does not create a containing block for them.
        */}
        {overlay ? <div className="absolute">{overlay}</div> : null}
        {/*
          The reservation is 56px above and 56px below, SPLIT and UNCONDITIONAL
          on purpose: `pt-14` here, inside the scroll section, and the consent
          band below the section. Symmetric is the whole trick: the centred
          rectangle sits at the same place in the frame on every surface,
          whether or not a footnote renders. 56px clears a two-line `text-xs`
          legal notice plus its padding.

          Do not make either half conditional on `footnote`. Dropping the band on
          the surface with no footnote is exactly the asymmetry that produced the
          ~40px jump across the navigation in the first place.

          It is also unconditional across SURFACES, including the signed-in portal
          views that never take part in the guest handoff and have no footnote to
          put in the band. That is deliberate, not an oversight: the guard is
          worth something only if it is the same everywhere, and a surface that
          opts out becomes the next place a shared composer silently centres
          against a different rectangle. The cost is an empty 56px band on those
          surfaces; the centring is unaffected, because the reservation is
          symmetric.
        */}
        {/*
          ONE `min-h` utility, not `min-h-full min-h-69`. Two conflicting
          utilities on the same element leave the winner to Tailwind's emission
          order, which is the exact failure mode
          `COMPOSER_HERO_CHROME_ROW_CLASSNAME` refuses to invite. `max()` asks
          for both in a single declaration: fill the section, and never fall
          below 220px of content room plus the 56px top pad. Long setup forms
          grow this wrapper and scroll the section; they never reach the band.
        */}
        <div className="relative flex min-h-[max(100%,276px)] w-full flex-col self-start px-4 pt-14 sm:px-6">
          {/*
            `items-center` on tablet and desktop, `items-end` on phone — a
            WEIGHTED centre rather than a bottom pin.

            At 412x915 the centred column put the composer's midpoint about 457px
            from the top: past comfortable thumb reach, with roughly 400px of
            nothing above it. Every competitor answers this by pinning the
            composer to the bottom. A hard pin was rejected here for two reasons
            specific to this component. The consent band below the section is
            where the guest consent footnote lives and must stay clear; and the
            status region hangs off the composer's bottom edge, so a hard pin
            would leave it no room before the section's edge.

            `items-end` lands the column on the section's bottom edge, which is
            the consent band's top edge, so the band itself is the clearance and
            the composer sits in the bottom third. Hanging rows that extend past
            the content box scroll within the section rather than overlapping the
            footnote. On phone the composer sits flush on that edge, so every
            status row (errors and Retry included) starts below the fold and needs
            a scroll: a deliberate trade-off against covering the consent line
            (CAN-2844). The reservation stays symmetric and unconditional, so the
            tablet and desktop rectangle — the one the handoff is pixel-locked
            against — sits where it always did in the frame.
          */}
          <div
            className={`flex flex-1 justify-center ${
              isPhone ? 'items-end' : 'items-center'
            }`}
            data-testid={centreTestId}
            data-layout-tier={tier}
          >
            {/*
              One frame on every tier, so a tier change (a tablet rotating, a
              window crossing the phone breakpoint) restyles the hero instead of
              remounting the composer and dropping its draft, focus and pending
              submit. The composer keeps one path through the tree: the same
              wrapper, with the phone-only pieces as placeholders around it.

              Tablet and desktop: the frame desktop Home uses. The composer's
              midpoint sits on this column's centre; the heading and any notice
              hang above it, the MCP sign-in strip and the status rows hang below
              it, and the hero actions follow in flow under them. Nothing that
              arrives around the composer moves it, which is what the guest
              handoff's pixel lock and the late-loading checklist both need.

              Phone: the frame's column layout, with the status hung off the
              composer's own bottom edge instead of the column's flow.
            */}
            <ComposerHeroFrame
              rhythm="compact"
              layout={isPhone ? 'column' : 'centred'}
              shellTestId={COMPOSER_HERO_SHELL_TEST_ID}
              above={
                isPhone ? (
                  headingNode
                ) : (
                  <>
                    {headingNode}
                    <span aria-hidden="true" className="h-5 sm:h-6" />
                    {composerNotice ? (
                      <div className="pointer-events-auto px-4">
                        {composerNotice}
                      </div>
                    ) : null}
                  </>
                )
              }
              composer={
                <div
                  className={isPhone ? 'relative w-full px-4' : 'w-full px-4'}
                >
                  {isPhone ? composerNotice : null}
                  {composer}
                  {isPhone ? composerAccessory : null}
                  {isPhone ? (
                    <div
                      className={`pointer-events-none absolute inset-x-0 top-full flex flex-col items-center gap-3 ${
                        statusHasContent ? 'pt-5' : ''
                      }`}
                      data-testid={statusTestId}
                    >
                      {statusRows}
                    </div>
                  ) : null}
                </div>
              }
              hanging={
                isPhone ? null : (
                  <div className="flex w-full flex-col px-4">
                    {composerAccessory}
                    <div
                      className={`pointer-events-none flex flex-col items-center gap-3 ${
                        statusHasContent ? 'pt-5' : ''
                      }`}
                      data-testid={statusTestId}
                    >
                      {statusRows}
                    </div>
                  </div>
                )
              }
              below={
                actionsShown ? (
                  <div
                    className="w-full pb-6 empty:hidden"
                    data-testid={heroActionsTestId}
                  >
                    {heroActions}
                  </div>
                ) : null
              }
            />
          </div>
        </div>
      </section>
      {/*
        The consent band: IN FLOW, below the scroll section, and rendered with or
        without a footnote on every tier and surface (see the reservation note
        above). Being outside the scroll container is what keeps the consent
        notice from ever being covered: hero actions, status rows and the
        accessory that run past the section's content box extend the section's
        scrollable overflow instead of overlapping this band. That also retires
        CAN-2844's documented overlap — status rows past the content box now
        scroll within the section rather than over the footnote.

        `min-h-14`, not `h-14`: legal text is never clipped. A footnote that wraps
        past the content box grows the band and moves the composer up, so the
        e2e coverage asserts the band stays exactly 56px on every tier; if it
        grows, trim this band's bottom padding on that tier rather than letting
        it grow silently.
      */}
      <div className="flex min-h-14 shrink-0 items-center justify-center px-4 pb-4 sm:px-6 sm:pb-6">
        {footnote}
      </div>
    </Surface>
  );
}
