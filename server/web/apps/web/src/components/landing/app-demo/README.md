# Home page app window

The hero's window is a captured picture of the desktop app: its DOM, the CSS rules
it uses and subset fonts. `demo-player.ts` steps it through more captured states.
`demo-timelines.ts` says what happens; its state and target names must match the
capture.

- Move only what the desktop transcript moves. Messages and tool rows have no entry
  animation, and nothing cross-fades. Check `ChatMessageList.tsx` and
  `streaming-text.css` before adding motion.
- The start view is server-rendered as a declarative shadow root. The browser build
  of the same import is empty (`snapshot-markup.browser.ts`), so the markup never
  ships in JavaScript.
- With reduced motion the window shows the last frame, with no pointer or Replay.
- Class names change with every capture. Never select on one.

## Regenerating

`generated/` comes from the home redesign lab, a **gitignored** folder at
`.playwright/home-redesign/` that is not in the repository.

1. Start the capture server:
   `node_modules/.bin/vite --config .playwright/home-redesign/lab/home-lab-capture.vite.mts`.
2. Run
   `FRAME_URL=http://127.0.0.1:5231/app-mockup/frame.html node .playwright/home-redesign/mockup-tools/snapshot.mjs`.
   Capture every demo together, because they share CSS and class names.
3. Copy `snapshot.generated.ts` and `demo.generated.ts` into `generated/`. Update
   `demo-timelines.ts` if the steps changed, and the heights in
   `app-demo.module.css` if the size changed.
4. Check the page at 1440 and 390 wide, with and without reduced motion.
