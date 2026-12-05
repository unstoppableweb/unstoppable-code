# Home page app window

The home page's app window (the hero's) is a
picture of the real desktop app, not a screenshot and not the app's code:
its DOM as drawn, the CSS rules that DOM uses, and its fonts cut to the
characters on screen, captured from the desktop renderer's own components
over sample data. A small player (`demo-player.ts`) steps the window through
more captured states while a cursor works in it.

| File                              | What it is                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `generated/snapshot.generated.ts` | The start view: document CSS (fonts, registered properties, sizing) and the shadow-root markup.                              |
| `generated/demo.generated.ts`     | The hero demo's states, as patches on the start view.                                                                        |
| `demo-timelines.ts`               | What the demo does, step by step. State and target names must match the capture.                                             |
| `snapshot-markup.browser.ts`      | The empty browser build of `#landing-app-snapshot` (`apps/web/package.json` `imports`), so the start view never ships in JS. |

## How it moves

The hero follows one task
from ask to shipped, one thing at a time (`demo-timelines.ts`). The player
moves only what the app's own chat moves:

- a change of state is applied in place, at once: a message appears at the
  end of the transcript, a status changes where it is, a menu opens (with
  the app's own CSS animation). Nothing cross-fades between states, glides
  to a new place or eases in;
- the transcript stays at its end, and scrolls there smoothly when its
  content grows (`pinned` in `demo-player.ts`: one scroll offset on one
  element, falling to nothing in about a third of a second);
- an answer streams in word by word, each stretch fading in over 180 ms, as
  in the app. It streams into the finished turn (no "answering" state in
  between): in the app a turn's working rows fold away when it ends and the
  text under them jumps up, which a visitor reads as a glitch. Where that
  fold makes the transcript shorter, what is above keeps its place and the
  answer grows into the room (`lifts`);
- a replay starts from the first view, which fades in.

Before adding motion, check what the desktop transcript does
(`ChatMessageList.tsx`, `streaming-text.css`): it has no entry animation on
messages or tool rows and switches chats at once.

## How it loads

- The hero's start view is in the page's HTML: `hero-app-demo.tsx` renders it
  as a declarative shadow root on the server. Its document CSS sits beside it.
  The browser build of the same import is empty, so the markup is in the HTML
  once and in no client chunk.
- The hero's player, states and timeline load 300 ms after mount.
- The window's size comes from CSS (`app-demo.module.css`: the
  768px height and 1024px narrowest layout, copied from the capture's
  `.cm*` rules), so
  nothing shifts when the picture or the demo arrives. It is captured at the
  size it is shown (1296 × 768), so the app's scroll offsets, menu positions
  and transcript resting places hold.
- With reduced motion the window shows its demo's last frame, with no
  pointer and no fades, and no Replay.
- Replay shows once the demo has played through: the white
  button on the window's bottom edge.
- After a client-side navigation to `/` there is no server-drawn picture; the
  hero then loads `generated/snapshot.generated.ts` as its own chunk.

## Regenerating

The capture renders the desktop renderer (`apps/desktop-app/src/renderer`,
`@canopy/desktop-shared`) in a browser, which `apps/web` may not import, so
the capture tool does not live here. It is the home redesign lab's
`mockup-tools/snapshot.mjs`, beside its dev frame (`lab/app-mockup/frame.html`,
the renderer's components over the sample data in `lab/app-mockup/data.ts`)
and the script it captures (`lab/app-mockup/demo-script.ts`). The lab also
captures a window per feature row (`lab/app-mockup/feature-scripts.ts`);
the page no longer shows those, so they are not copied here.

1. Start the lab's private capture server (Node 24, from the repository
   root): `node_modules/.bin/vite --config .playwright/home-redesign/lab/home-lab-capture.vite.mts`
   (port 5231).
2. Capture: `FRAME_URL=http://127.0.0.1:5231/app-mockup/frame.html node .playwright/home-redesign/mockup-tools/snapshot.mjs`
   (Playwright's Chromium and `/usr/bin/python3` with fontTools). Every demo
   shares one capture's CSS, fonts and class names, so capture them together.
3. Copy `snapshot.generated.ts` and `demo.generated.ts` from
   `.playwright/home-redesign/lab/app-mockup/` into `generated/` here.
4. If the script's steps changed, copy its timeline into `demo-timelines.ts`,
   and if the window's size changed, `snapshot.mjs` `HEIGHT` and the
   `.fit` and `.window` heights in `app-demo.module.css`. The page puts one
   trim of its own on the hero's picture, `HERO_WINDOW_TRIMS_CSS` in
   `app-window.ts` (the first message 16px under the chat's tab); move it
   into the lab's `shell-frame.css` at the next capture and delete it there.
   Class names change with every capture: never select on one.
5. Check the page at 1440 and 390 wide, with and without reduced motion.

The lab is a gitignored working folder. Moving the capture tool and its dev
frame into the repository (beside the desktop renderer, which it renders) is
open follow-up work.
