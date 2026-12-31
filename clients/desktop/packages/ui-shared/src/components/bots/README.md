# Bot identity display

`BotGlyph` renders a portable `BotGlyph` from `@canopy/protocol/bot-glyph`.
Use its dedicated `@canopy/ui-shared/components/BotGlyph` entry when only the
identity tile is needed; the picker and emoji data can be tree-shaken away.
`BotGlyphControl` is the settings avatar and its anchored picker. Hosts own the
value, saving, and recent emoji history. On the default orbit, color choices
remain pending locally until an icon or emoji is explicitly selected. `BotGlyphPicker` is the same picker
body for other host-owned overlays. The picker and avatar control are not
mounted in the product yet; `BotGlyph` shows in Bot-sent message titles
(BOTS-10), behind the `bots` Labs experiment. `BotIdentityDirectory` is the
one display identity source (glyph, name, tint). Its `live` flag follows
`isBotLive` (`@canopy/protocol/bot-liveness`): an archived Bot keeps its name
on past messages, but marks about its current activity, such as the creator
mark, render nothing. `BotTintLayer` paints a bubble's Bot tint behind its
content.

`BotProposalCard` shows a Bot proposal (`bots.propose`) in the chat that made
it: what would be created or changed, its state, and Create Bot, Apply changes
or Not now. `deriveBotProposalCardModel` derives everything shown from the
host's view of the proposal record and the answer in flight, so a reopened
chat shows the record's state. Without `onAnswer` the card is read-only. The
desktop mounts it under the `bots.propose` tool call (CAN-8133); the web does
not mount it yet.

`WorkCard` shows one piece of work a Bot started from its chat (a Task, a
chat, a worktree or a workflow run): its kind, title, status, rows such as
the branch, an unread dot and an optional Open. `readWorkStartToolCall` reads
the started work from a successful DispatchAction call's input and receipt.
Both are pure; the host reads the live status and opens the work. The desktop
mounts the card in place of the starting tool row (CAN-8874); the web does
not mount it yet.

Use `deriveBotColors(color, theme)` for tile, ink, bubble, and swatch colors.
`theme` contains resolved sRGB semantic surface/foreground/categorical tokens,
not a fixed light/dark palette. The components resolve their owning document's
tokens and remeasure on theme changes. Custom hex is user data, normalized to
six digits and never interpolated into CSS. Invalid data falls back to the
neutral token. The helper solves 4.5:1 ink against the hosting surface, tile,
and bubble, and chooses a contrasting selected-swatch check. The stored custom
color remains unchanged. Emoji tiles are neutral while their color remains
available to future bubble consumers.

The bounded emoji and custom-color exceptions are specified in the
[Bot UX plan](../../../../../docs/planning/2026-11-12-user-defined-bots/02-product-and-ux.md#glyph-picker).
Controls and status icons remain manifest Lucide icons. Icon artwork sizes use
DESIGN.md's scale rather than the mock's off-scale 11/13/26px sizes. The native
color-area slider changes saturation with Left/Right and brightness with
Up/Down; Shift takes larger steps. Hue uses the shared Slider.

## Bundled emoji data

`emoji-data.json` contains the fully-qualified identity entries and English
CLDR short names from Unicode Emoji 16.0's
[emoji-test.txt](https://unicode.org/Public/emoji/16.0/emoji-test.txt), grouped
by its standard categories, excluding standalone Components. The Unicode
license is beside it in `UNICODE-LICENSE.txt`. It contains no images or font
assets. Native platform emoji fonts render the text, with no runtime fetch or
new CSP origin. The picker has Bot (icons and color) and Emoji tabs, plus
Generate and Upload when a host passes their panels. The Emoji tab's field
takes a pasted or typed emoji and applies it only when
`normalizeSingleEmoji` (`@canopy/protocol/bot-glyph`) accepts it, the same
rule every new glyph write meets. The grid renders 120 entries at a time, with Show more emoji;
search always covers the entire bundled set. Frequently used is shown only
when the host supplies actual history. Host history is neither stored nor
invented by this package.

`BotGlyphControl` always passes the Upload panel (`BotImageUpload`) and opens
on it when the avatar is an image. A dropped, pasted or browsed file goes
through `bot-image-upload.ts` only: its first bytes must be PNG, JPEG, GIF or
WebP (never SVG); the file is at most 20 MB and its header size is bounded
before decoding; it decodes upright with the first frame of an animation.
The framing step crops a square (circle preview) and encodes a still WebP
(PNG if WebP is unavailable) of 256, 192 or 128 px that
`isValidBotImageGlyph` accepts. Refusals are fixed text that never names the
file.

`BotGlyphControl` passes the Generate panel (`BotAvatarGenerate`) only when
the host gives `generateAvatar` (desktop Bot settings and New Bot). The
model's SVG is read only by `bot-avatar-svg.ts` (allow-list rebuild, never
inserted into the page) and drawn as an image. Upload and Generate share one
encoder, `bot-avatar-encode.ts` (`pickAvatarEncoding`): the same ladder of
sizes and formats and the same `isValidBotImageGlyph` check. Use on either
tab applies the image and closes the picker.

`bot-tile-avatar.ts` draws a tile avatar (CAN-10440): a two-by-two mosaic of
quarter circles, dots and blocks in one theme color on a tinted rounded
square, chosen by a seed. `botTileAvatarSvg(seed, theme)` returns the SVG with
the theme's categorical color resolved (`deriveBotTileAvatarColors`), and
`drawBotTileAvatar(seed, theme)` encodes it through the same ladder as Upload
and Generate into an ordinary image glyph. No model or network call; the same
seed gives the same shapes and color key, and the seed is never written into
the markup. Hosts read the theme with `useBotColorTheme`. A saved tile keeps
the colors it was drawn in, as an uploaded picture does.
