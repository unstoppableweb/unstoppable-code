# Mobile design system

The rules for hierarchy, color and motion are in [phone design](../../../DESIGN.md).
Developer options → Design system shows every component and its states. Never copy a
hex color into a widget or edit `brand.g.dart`, which the brand generator writes.

## Tokens

- Colors: `AppColors.of(context)`, by name (`colors.surface`) or by the desktop name
  (`colors['bg-positive-muted']`). Unknown names throw. Use `StatusColors` for
  operational statuses.
- Radii: `AppRadii`, which mirrors `packages/ui-shared/src/styles/canopy-tokens.css`.
- Spacing and borders: `AppDimens`. The page owns the space between sections.
- Type: `AppTypography`. A root screen has one `largeTitle`. Uppercase an `overline`
  at the call site.
- Motion: `AppMotion`. Every animation holds still under `AppMotion.reduced(context)`.

## Components

- **`CanopyScaffold`**: the body runs under the app bar. Add
  `CanopyScaffold.contentPaddingOf(context)`, read from a descendant of the body, to
  the scroll view's own padding, not to a `SafeArea` around it. A centered form may
  pass `includeFade: false`.
- **`CanopyIconButton`** for app bar and row actions. Its 40px surface keeps a 48px
  touch target.
- **`CanopyTextField`** for every form input and **`CanopySearchField`** for every
  list filter. Both are filled and borderless, unlike desktop's shadowed fields.
  Clearing a search never submits it.
- **`CanopySettingsSection`** and its rows for grouped settings. Titles never
  truncate, and there are no dividers. Loading rows stay in place and never spin.
- **`CanopySettingsMenuRow`** opens with `showMenu`. Do not use `MenuAnchor`: on the
  pinned Flutter version iOS VoiceOver misplaces its options
  (flutter/flutter#182604).
- **`CanopyCard`** for a raised group, and **`CanopyPressable`** for a tappable
  surface.
- **`ProjectTint`** and **`ProjectGlyphTile`** draw a project the same way in every
  list.
- Set `CanopyButton.semanticsLabel` when a short label needs context.
