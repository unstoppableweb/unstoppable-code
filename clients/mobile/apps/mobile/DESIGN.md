# Phone design

This refines the repository's [design contract](../../DESIGN.md) for the
Flutter phone app. Everything in `DESIGN.md` and `docs/design/` still applies
unless a section below names the rule it changes. Tokens, components and
their APIs are in [`lib/ui/core/DESIGN_TOKENS.md`](lib/ui/core/DESIGN_TOKENS.md).

The phone is where people check on work in short visits: what needs me, what
changed, start something, talk it through. It reads at arm's length, one hand,
often in passing. The desktop's dense, quiet chrome made every phone screen
one flat level, so the phone leans harder on hierarchy, color with meaning,
touch feedback and motion than desktop does.

## Hierarchy

- A root screen leads with one large title (`AppTypography.largeTitle`).
  Sections inside it use `sectionHeading`; card and unread-row titles use
  `strongTitle`; small labels over a card's content use `overline`.
- These roles go above the desktop's 450 weight ceiling (650 and 720). This
  changes [typography](../../docs/design/typography.md) weights on the phone
  only: at phone sizes a 450 heading does not outrank its 450 rows.

## Surfaces

- Groups sit on raised `CanopyCard`s (`surfaceRaised`, `AppRadii.xxl`) on the
  page `background`. Light mode lifts them with a soft shadow; dark mode uses a
  hairline, since shadows vanish on near-black. This refines
  [surfaces](../../docs/design/surfaces.md) "earn every surface": on the phone
  the card is the tap target and the group boundary, so it earns its place.
- A card that needs the person, such as Home's Needs you, takes the warning
  role as its edge. That is the only colored card edge.
- Home's composer floats in a dock over a fade, because it is the screen's
  primary action and must stay reachable while the lists scroll. It is the
  structural reason the [principles](../../docs/design/principles.md) ask a
  floating control to have.

## Color

- A project's color identifies it everywhere it appears: recent rows, project
  cards and their worktree rails draw it with `ProjectTint`. Needs you uses the
  warning role, unread the accent, a speaking agent `fg-special` and the person
  the accent. Color without one of these meanings is still not allowed.
- Voice mode is always dark, whatever the app's appearance, like a phone call.

## Motion and touch

- Taps settle the surface slightly inward (`CanopyPressable`) and play an
  `AppHaptic`: selection for opening and toggling, an impact for committing,
  success when setup finishes.
- Lists fade and lift in once on first appearance (`CanopyEntrance`), never on
  refresh. Everything holds still under Reduce Motion, and no state depends on
  an animation finishing.

## Approved exceptions

| Rule                                                                                                                  | Surface                  | Why                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Reject decorative gradients and glow](../../docs/design/principles.md#reject-these-defaults)                         | Voice mode's focal aura  | The aura is the call's level meter: its size follows the live microphone and computer levels and its color says who is talking. It holds still when nobody speaks and under Reduce Motion. |
| [Reject decorative gradients and glow](../../docs/design/principles.md#reject-these-defaults)                         | Setup's connected screen | One soft wash in the positive role behind the success mark marks the end of setup. It appears once.                                                                                        |
| [Reject a centered hero over cards and oversized welcome copy](../../docs/design/principles.md#reject-these-defaults) | Sign-in welcome          | The first screen a new person sees says in one line what the phone is for, with three small previews of real features. It is the only place the app explains itself.                       |
