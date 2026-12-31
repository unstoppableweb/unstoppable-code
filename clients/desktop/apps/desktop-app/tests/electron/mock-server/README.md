# Shared UI-automation mock server

`start.mjs` runs once for the whole Playwright suite, from the `webServer` block
in `playwright.config.mjs`. It serves the stand-ins that an E2E build calls
instead of Canopy Cloud, model providers, GitHub, Linear and Jira, plus the
`/__mock/*` control plane.

Browser Lab (`routes/browser-lab.mjs`) is the exception: serve it from its own
loopback listener with `createBrowserLabServer`, never from this server, so that a
browser agent allowed on its origin can reach nothing else.

Tests run in parallel against this one server, so **all test state is namespaced
by a credential `key`**. A route extracts the key from the request, calls
`getScenario(key)`, and answers from its own slice, or from an inert default
when the slice is missing. Never read or write process-global state to decide
what to return. The default scenario is frozen.

## Control plane

Bodies and responses are JSON.

| Method   | Path                                  | Effect                                                              |
| -------- | ------------------------------------- | ------------------------------------------------------------------- |
| `POST`   | `/__mock/state`                       | `{ key, scenario }` registers a scenario                            |
| `GET`    | `/__mock/state/:key`                  | Current scenario, including state that routes recorded on it        |
| `DELETE` | `/__mock/state/:key`                  | Clear one scenario                                                  |
| `POST`   | `/__mock/reset`                       | Clear every scenario                                                |
| `GET`    | `/__mock/activity/:key`               | Counters that routes record                                         |
| `GET`    | `/__mock/requests?key=`               | Inference requests for the key, without prompt or argument text     |
| `POST`   | `/__mock/barrier`                     | `{ key, name }` releases a named barrier for good                   |
| `GET`    | `/__mock/barrier?key=`                | `{ barriers: [{ name, waiting, released }] }`                       |
| `POST`   | `/__mock/inference-journal`           | `{ name, ownerPid }` logs every inference request, whatever its key |
| `POST`   | `/__mock/github/reference-holds/:key` | `{ held }` holds or releases GitHub reference reads                 |

Replacing or clearing a scenario also resets its runtime state, attempts,
barriers and observations. To change a scenario that is running, use the
route's own control paths. Only one inference journal can be open, so specs that
use it run in the single-worker `survival` lane. Release GitHub holds in
`finally`.

## Scenario

Every slice is optional and belongs to one route module. Read its fields and its
`/__mock/` control paths there, and find examples in the specs that seed it:

| Slice            | Module                       | Seeder                            |
| ---------------- | ---------------------------- | --------------------------------- |
| `cloud`          | `routes/cloud.mjs`           |                                   |
| `cloudProjects`  | `routes/cloud-projects.mjs`  |                                   |
| `sharedPlans`    | `routes/shared-plans.mjs`    | `seeders/sharedPlanCloud.mjs`     |
| `hostedSettings` | `routes/hosted-settings.mjs` | `seeders/hostedSettingsCloud.mjs` |
| `llm`            | `routes/llm.mjs`             |                                   |
| `github`         | `routes/github.mjs`          |                                   |
| `linear`         | `routes/linear.mjs`          |                                   |
| `jira`           | `routes/jira.mjs`            |                                   |
| `authUsage`      | `routes/authUsage.mjs`       |                                   |
| `memorySync`     | `routes/memory-sync.mjs`     |                                   |

Every account looks entitled unless `cloud.orgBillingStates` says otherwise. A
spec for a lapsed team must set it, or it passes against unmodified code.

## Defaults and limits

- Set `cloud.account.id` to a UUID for a Ledger spec, or its scopes don't sync.
- Without `hostedSettings`, a key's sign-in link falls through to
  `routes/cloud.mjs`. After the link is minted, requests are authenticated by the
  session cookie, not the key.
- The `linear` key is the raw API key, with no `Bearer`. Each GraphQL operation is
  counted as `linear:<operation>` in that key's activity.
- The `jira` key is the API token inside the Basic credentials. `jira.sites` maps
  each `<name>.atlassian.net` the token opens to `{ email?, account?, linkHost?,
  projects?, issues?, failure? }`; any other site or email answers 401. `failure`
  is `unauthorized`, `forbidden`, `rate-limited` or `unreachable`. Requests are
  counted as `jira:<site>:<path>`.
- Shared artifacts have no slice. Their state is per bearer key, under
  `/__mock/shared-artifacts/`.
- Some checks the real services make are missing, so passing against the mock
  does not prove them. `sharedPlans` trusts the client's `snapshotHash`.
  `cloudProjects` matches remote keys only, and a claim never expires.
  `memorySync` has no quotas, retention or secret scan.

## Keys

`control-plane.mjs` exports the helpers:

| Helper                                   | Source                                         |
| ---------------------------------------- | ---------------------------------------------- |
| `keyFromBearer(request)`                 | `Authorization: Bearer <key>` or `token <key>` |
| `keyFromApiKey(request, { header })`     | A named header                                 |
| `keyFromApiKey(request, { query, url })` | A named query parameter                        |
| `markerFromText(text)`                   | A `[Canopy-C<id>]` marker in the prompt        |

A prompt without a marker also matches a scenario registered as
`prompt:<exact typed prompt>`. Demo videos use that, with `helperStepsById` for
the helper requests the prompt triggers.

## Scripting model replies

`llm.steps` answers turns in order, using the conversation history to pick the
step. `llm.stepsByRequestTag` answers a prompt that carries
`[Canopy-Mock-Request:<tag>]`, whatever its history. These step fields work the
same on every transport:

A step is `{ text?, thinking?, toolCalls?, stopReason?, usage?, streamMs?,
chunkChars? }`. `streamMs` is the total time the reply takes to stream. A tool
call is `{ name, input, id? }`; give an `id` when a turn has several steps, or the
IDs repeat. `writesPlanModePlanFile: true` on a `Write` call takes `file_path`
from the plan-mode reminder in the request.

| Step field                               | Meaning                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `stepId`                                 | Stable identifier, required with `attempts`                                                                |
| `attempts: Step[]`                       | Alternatives used in order for repeated requests; the last one repeats                                     |
| `waitFor`                                | Emit nothing until this barrier is released                                                                |
| `waitAfterText`                          | Hold the reply after the first `chunkChars` of `text`, or after all of it on Anthropic, until released     |
| `barrierTimeoutMs`                       | Barrier timeout, 30000 by default                                                                          |
| `delayMs`                                | Delay after the barrier                                                                                    |
| `error: { kind, status?, afterFrames? }` | `status` answers an HTTP error, `disconnect` closes at once, `midstream` closes after `afterFrames` frames |
| `error: 'no_billing_source'`             | The hosted no-billing refusal: HTTP 402, or `response.failed` on a WebSocket                               |

- `strict: true` on the scenario fails an unmatched request with
  `mock_unmatched` instead of a benign reply.
- `llm.requiredSystemText` checks system or developer text.
  `llm.requiredUserText` checks user text, which is where Codex pipeline
  instructions arrive.
- `llm.openAiStepCursor: 'completed-scenario-tool-calls'` advances a step only
  after a scripted function call has its output in the history. Use it when a
  client adds its own assistant items before the first prompt.
- `llm.requestTextObservers` records whether a request held some text:
  `{ key, text, requestTag?, scope?: 'tools', lastMessageContaining? }`.
- `llm.captureRequestBodies: true` adds bodies to `/__mock/requests`. Use it only
  with synthetic scenarios.
- `gatewayCredential: { rejected: true }` on a scenario registered under an AI
  gateway key answers that key's inference requests 401 after any barrier, so a
  held turn is refused too. `GET /v1/models` still answers.
- To let a refused turn succeed on resend, replace the scenario. Update the cloud
  eligibility fixture separately.
