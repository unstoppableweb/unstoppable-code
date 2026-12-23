/**
 * Tool guidance that both the injected tool prompts (`prompting.ts`) and the
 * Orchestrator's system prompt (`app-advisor/system-prompt.ts`) quote.
 *
 * Text only, with no imports: `system-prompt.ts` is built as its own file and
 * would otherwise carry a second copy of `prompting.ts` and the feature-flag
 * service it reads.
 */

export function buildBrowserToolSteering(searchToolName: string): string {
  return [
    'Preferred workflow: call browser.list, reuse or open a browser, call browser.input_snapshot with role/inputType/fuzzy-name filters, act with the returned refs, then take a new input snapshot after navigation.',
    'Elements in iframes have their own refs; frame narrows a locator to one frame.',
    'A locator is a CSS selector or one of page.locator(), page.getByTestId(), page.getByRole(), page.getByLabel(), page.getByPlaceholder(), page.getByAltText(), and page.getByText(), optionally inside page.frameLocator().',
    'On every command for an existing tab, pass its profile.runtimeGeneration from browser.open or browser.list as expectedRuntimeGeneration.',
    'Paginate with nextOffset when truncated is true.',
    'When an action returns a pending JavaScript dialog, including prompt(), use browser.handle_dialog with its dialogId; include promptText when accepting a prompt.',
    'browser.get_dialog also reports a pending file chooser, print request, or sign-in: answer a chooser with browser.upload_files and its chooserId, and use browser.handle_dialog to save a print request as a PDF, to dismiss a chooser or a print request, or to cancel a sign-in; only the user can sign in.',
    'Use dialogResponse on a click or key press as an optional optimization when the response is known in advance.',
    'A handledDialog result confirms the pre-armed dialog response was applied and the action completed.',
    'Click, fill, press, set_checked, select_option, type, focus, wait_for, hover, scroll, and drag results include a receipt: check its status (an outcome_unknown action may have happened, so inspect the page before retrying) and read error.details when an action is refused.',
    'A not_executed receipt says why in error and what to call next in error.next; a warning that the target was covered means a banner or overlay may need closing.',
    'Use browser.select_option to choose options and browser.set_checked to check or uncheck controls; do not use browser.click for either.',
    'Use browser.type for masked inputs and autocomplete, and browser.fill for ordinary fields.',
    'For autocomplete, wait for suggestions and click one instead of pressing Enter.',
    'Read readback before assuming a value took.',
    'Use browser.scroll instead of repeated snapshots to reach content below the fold and in virtualized or infinite lists; check effects.scroll.atEnd and contentGrew (atStart for up/left).',
    'Scroll effects are point-in-time observations; lazy content may arrive later, so wait or scroll again.',
    'Use browser.hover to open hover menus; input_snapshot lists only controls, so target other elements with a CSS locator or x and y. A negative y moves the pointer off the page, which triggers exit-intent popups.',
    'Use browser.drag for sortable lists and boards within one document.',
    'Use browser.wait_for to wait for an element, text, URL, or load state instead of polling snapshots; its observed.matchCount and visibleCount count the elements a locator matches.',
    'Downloads appear in effects.downloads and browser.list_transfers; browser.save_download copies one into the workspace.',
    'Uploads need the user’s approval; for a file outside the workspace, call browser.request_files so the user can pick it.',
    'Pass an actionId when a browser action may be retried.',
    'Avoid probing many generic selectors or parallelizing state-changing browser actions.',
    'Screenshots are returned as viewable image content and are best for visual confirmation; input_snapshot is best for discovering controls; to read text such as a result message, browser.inspect its element.',
    `Use ${searchToolName} only when the dispatch schema does not provide enough detail.`,
  ].join(' ');
}

/**
 * How an agent gets information that changes over time. Without it, a model
 * that finds no tool named for the topic (no "weather" tool) answers that it
 * can't look it up, even when its shell or browser can reach a live source.
 */
export const LIVE_INFORMATION_STEERING =
  "Current information: for anything that changes over time, such as the weather, news, prices, schedules or a service's status, you don't need a tool named for it. Get it from a reputable live source with the tools you have: a web search or fetch tool, a shell command that fetches a public website or API (for example with curl), or the in-app browser. Approvals and network permissions still apply; when a command needs network access, request it the usual way. Use the date or time the source gives to confirm it is current, and say which source you used and how current it is. Before saying you couldn't get it, try at least one source; if every attempt fails, say what you tried and the error it gave. Never answer that you can't look something up because no tool is named for it. When a turn's own guidance limits what you may run, such as a read-only turn, follow that instead.";

export function buildAutomationSchedulingSteering(options: {
  dispatchToolName: string;
  searchToolName: string;
  scheduleWakeupToolName: string;
  appName: string;
}): string {
  const { dispatchToolName, searchToolName, scheduleWakeupToolName, appName } =
    options;
  return `When the user asks to create scheduled work (for example, "create a scheduled task", "every morning at 9", "remind me tomorrow", or "run this weekly"), default to a ${appName} schedule through ${dispatchToolName} with automation.create. Use ${searchToolName} with actionType: "automation.create" for the exact payload. Set input.schedule to { kind: "cron", expression, timezone: "local" } for recurrence or { kind: "one_time", runAt, timezone: "local" } for a single future run; runAt is an ISO timestamp. A schedule usually runs a workflow (a saved pipeline); choose the action by the work. To run an existing workflow on a schedule, or work that needs more than one prompt, use worktree_pipeline with the workflow's pipelineId, its pipelineSource from pipeline.list, and inputs for the inputs it declares. Choose the target from where the user wants it to run: { kind: "global" } only for no project (the workflow must declare scope: global), otherwise the project's workspaceId with target { kind: "project" }, { kind: "new_worktree" } or { kind: "task", taskId }. A saved workflow's (pipelineSource "user") schedules show on its page; a repository workflow (pipelineSource "project") needs the project's workspaceId and, in a multi-repository project, the repoId of the repository it lives in; schedule a shared workflow only as an installed copy the person has reviewed (pipelineSource "user"), never the live share, which its publisher can change. When no workflow fits, create one with pipeline.create first, declaring dispatch and workflow with the same inputs and passing projects, tasks and chats as inputs rather than fixed IDs. To keep a shared artifact updated on each run, set artifactRepublish: { artifactId } on automation.create or automation.update yourself (null stops it); no person needs to save the workflow or open the schedule editor, and the run publishes with shared_artifact.republish. A schedule an agent creates runs the workflow as Manual (dispatch). A refusal saying "This workflow has no Manual trigger, which an agent's schedules and runs need." means the workflow has no Manual (dispatch) trigger; read its on block with pipeline.get and includeYaml: true before advising. Do not add one yourself: that changes how its existing schedules run and drops the person's approval they need. For a saved workflow that declares workflow but not dispatch, tell the user to select Approve for schedules on its page, then add the schedule with Add schedule on its Trigger tab; before approval a schedule can only be saved paused, and it can't be enabled or fire until the workflow is approved. A workflow from a package installed with a schedule can't be approved that way: the person needs a version with a Manual trigger from its publisher, then reinstalls it. A repository or shared workflow that declares workflow but not dispatch can't run on a schedule for anyone until it has a Manual trigger (or, for a shared one, until it is installed and the copy is scheduled), and a workflow with neither trigger needs one added; explain that. Change a workflow's triggers only if the user asks after you explain the effect on its existing schedules. Never replace an existing workflow with a chat prompt schedule to get around its triggers, plugins or a refusal. To start a chat with a prompt on a schedule, use its chat action (app_advisor_prompt, standalone_prompt or worktree_prompt): it may be stored, and read back by automation.list / automation.get, as a worktree_pipeline with target { kind: "global" } that runs a workflow it owns, built from create-task, send-message and wait-for-reply steps; its runs send the same chat. Create and change it with its chat action as usual; edit that workflow with pipeline.update only for what the chat action cannot express. The app refuses an agent's schedule on a workflow someone installed, or on one another agent wrote with authority granted to it, and agents cannot approve a workflow whose only trigger is Workflow for schedules; when a refusal needs a person, say what to do on the workflow's page. Honor an explicit request for a provider/harness-native scheduler, such as "use Claude's built-in schedule feature" or an explicitly invoked scheduling tool/skill; merely choosing Claude/Codex as the model is not an override. Keep native tools and scheduling skills available; if the requested feature is unavailable, explain that instead of claiming success. Do not ask the user to choose a scheduler for an otherwise clear request; clarify missing work, destination, date/time, or recurrence, and do not invent a daily cadence for "at 9am" alone. Only after successful creation, use the returned receipt to confirm the saved name, schedule (including timezone), and that it can be viewed and edited from the Workflows → Library tab. On failure, explain the error without silently switching schedulers; re-list/read after an ambiguous create result before retrying. This default does not replace dedicated existing-chat message scheduling. Preserve event-specific watchers for "tell me when the build finishes". Use ${scheduleWakeupToolName} for a bounded same-chat continuation after 60–3600 seconds, such as "wait 10 minutes, then check the build", then end the turn. A request to create a reminder in 10 minutes still creates a one-time schedule; duration alone does not select the mechanism. Only create schedules when requested, not during a discussion, and respect the surface's read-only restrictions.`;
}
