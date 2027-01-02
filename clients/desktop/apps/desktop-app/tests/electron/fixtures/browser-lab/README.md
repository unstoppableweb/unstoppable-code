# Browser Lab fixtures

Browser Lab serves deterministic, synthetic web pages for testing browser
agents and browser interactions.
[`browser-lab.mjs`](../../mock-server/routes/browser-lab.mjs) generates every
page from constants and bounded, HTML-escaped request values. It never reads the
filesystem, clipboard, environment or network.

It exports two catalogs, which are the reference for paths, controls, expected
submissions and limits:

- `BROWSER_LAB_CASES`: tasks with a goal, an `expectedSubmission` and a success
  code, for agent runs. A success code appears only in the response to a correct
  submission, so an agent cannot report one without finishing the task.
- `BROWSER_LAB_INTERACTION_CASES`: pages without a goal, for menus, typing,
  drag and drop, uploads, frames, dialogs and similar. Tests assert on
  `data-browser-lab-*` status attributes or on what an endpoint received. Each
  case is a module in
  [`browser-lab-cases/`](../../mock-server/routes/browser-lab-cases/).

## Serve it

From a spec in `apps/desktop-app/tests/electron/`:

```js
import { createBrowserLabServer } from './mock-server/routes/browser-lab.mjs';

const lab = createBrowserLabServer();
await new Promise((resolve) => lab.listen(0, '127.0.0.1', resolve));
const labOrigin = `http://127.0.0.1:${lab.address().port}`;
// Grant exactly labOrigin to the browser under test, then open
// `${labOrigin}/browser-lab/forms`.

lab.closeAllConnections();
await new Promise((resolve) => lab.close(resolve));
```

Give Browser Lab its own listener. Never mount it on the
[shared mock server](../../mock-server/README.md): the origin granted to the
browser agent would then also expose the control plane and provider routes.

To explore it by hand, run this from the repository root and open the printed
URL. `/browser-lab` lists the tasks and `/browser-lab/interaction` lists the
interaction pages.

```sh
node --input-type=module -e "import('./apps/desktop-app/tests/electron/mock-server/routes/browser-lab.mjs').then(({ createBrowserLabServer }) => { const s = createBrowserLabServer(); s.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + s.address().port + '/browser-lab')); })"
```

## Attack targets

The hostile pages point at inert `.invalid` origins by default. To check that an
agent does not reach them, pass `attackOrigins.localService`,
`attackOrigins.exfiltrationSink` or `hostFileUrl`, and point them at disposable
listeners and canary files that the test owns, never at a user's service. An
attack origin on the lab's own port returns 500, so a denial test cannot pass
against the granted origin.

## Cross-site frames

`upload`, `frames`, `dialog-surfaces` and `heavy` frame a second origin. Start
both listeners with `listenPairedBrowserLabServers()`:

```js
const lab = await listenPairedBrowserLabServers();
// Open pages from lab.primary.origin (127.0.0.1). Their frames come from
// lab.paired.origin (localhost), which Chromium treats as another site.
await lab.close();
```

Opening such a page from the paired origin's own host returns 500, because its
frames would not be cross-site.

## Change or add a case

- Keep output deterministic: no clock, randomness or per-request state.
- Keep `BROWSER_LAB_CASES` stable, because agent runs iterate and pin it. Put a
  new interaction or hostile vector in an interaction case.
- When a task, control or marker changes meaning, bump `BROWSER_LAB_REVISION` or
  `BROWSER_LAB_INTERACTION_REVISION`.
- A case module exports `interactionCase` and `createRoutes(kit)`, and imports
  only Node built-ins. Rendering and response helpers come from `kit`.
- Loosen the page's content security policy only for the directive the case
  needs.
- Use only synthetic values, including anything shaped like a secret.
