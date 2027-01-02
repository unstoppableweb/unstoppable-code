# Desktop performance suite

Follow the
[required change sequence](../../../../docs/desktop-app-performance.md#required-change-sequence)
and [matching rules](../../../../docs/desktop-app-performance.md#matched-means-matched)
before optimizing. `profiles.mjs` lists the profiles, scenarios and flags.

```bash
pnpm run perf:desktop:smoke
pnpm run perf:desktop --profile baseline --scenarios loaded-ui,large-transcripts
pnpm run perf:desktop --profile baseline --scenarios chats --diagnose
pnpm run perf:desktop:compare before.json after.json
pnpm run perf:desktop:compare:interleaved --release-like --baseline-root /path/to/unchanged --candidate-root . --profile baseline --scenarios <names>
```

- Runs are headless. Results go to the ignored `.performance/desktop/`, and only
  the newest two smoke runs are kept.
- E2E-build timings are relative. Only matched `--release-like` runs support a
  claim about production.
- A faster result does not count if the related Electron specs fail, and passing
  specs do not show an improvement. You need both.
- `power-user-idle` and `power-user-active` are a matched pair. Use all three
  `cowork-default-*` scenarios together for list scaling.
- The multi-chat streaming scenarios need Linux or macOS.
- The scenarios in `STAGED_DAEMON_SCENARIO_NAMES` (`profiles.mjs`) run on the
  E2E daemon, because only that build uses the mock Linear and model servers.
  Add a scenario there when it waits for an agent's answer in a project chat.
  `perf:desktop` builds that daemon in the checkout it measures, and the Desktop
  Performance Pair workflow builds it for each side.
  For your own interleaved run, build it in both checkouts with
  `CANOPY_E2E_BUILD=1 pnpm run build:core-daemon`.
- The plugin picker windows its table. Read row counts from `data-row-count`,
  not from `tbody tr`.

`work-metrics.json` and `work-ceilings.json` are checked-in inputs to the
[local work-counter ratchet](../../../../docs/desktop-app-performance.md#work-counters-and-the-local-ratchet).
