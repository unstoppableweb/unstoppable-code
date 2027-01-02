# Bot identity display

Hosts own values, saving and history; these components only display and report.

- Import `@canopy/ui-shared/components/BotGlyph` when you need only the tile, so that
  the picker and emoji data are left out of the bundle.
- `BotGlyphPicker` offers 29 bitmap portraits from `bitmap-avatars.json`.
  A preset uses the existing icon name and color fields. Keep its ID stable
  and its PNG background transparent. Passing `generateAvatar` adds a plus
  button after the portraits. Use combines the generated portrait and
  selected background into a PNG. All three tabs share 12 color swatches.
  `BotGlyph` also displays saved images, shapes and retired portraits.
- `BotIdentityDirectory` is the one source of a Bot's glyph, name and tint. An
  archived Bot keeps its name on old messages, but marks about its current activity
  render nothing.
- Get colors from `deriveBotColors(color, theme)` with the theme's resolved tokens. It
  solves for text contrast separately from the avatar background and
  validates custom colors. Never put a custom hex into CSS directly.
- `BotProposalCard` shows the proposal record's own state, so a reopened chat is
  correct. Without `onAnswer` it is read-only.

## Untrusted images

- An uploaded file goes only through `bot-image-upload.ts`: PNG, JPEG, GIF or WebP by
  its first bytes, never SVG, and size-checked before decoding.
- A model's SVG is read only by `bot-avatar-svg.ts`, which rebuilds it from an
  allow-list. Never insert it into the page.
- Upload, Generate and tile avatars share `bot-avatar-encode.ts` and must pass
  `isValidBotImageGlyph`. A pasted emoji must pass `normalizeSingleEmoji`.

`emoji-data.json` comes from Unicode Emoji 16.0's
[emoji-test.txt](https://unicode.org/Public/emoji/16.0/emoji-test.txt), without
standalone Components. Its license is `UNICODE-LICENSE.txt`.
