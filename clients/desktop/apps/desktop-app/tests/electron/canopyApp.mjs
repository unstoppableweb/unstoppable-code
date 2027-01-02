import { expect, test } from '@playwright/test';
import {
  openActivitySectionTab,
  pipelineDispatchButton,
  WORKFLOW_RUNS_SECTION_ID,
} from './workflowRunsSection.mjs';

const ACCOUNT_PAGES_WITH_DEVICE_SETTINGS = new Set([
  'account',
  'notifications',
  'git',
]);

const dataDirs = new WeakMap();

export function noteAppDataDir(context, userDataDir) {
  dataDirs.set(context, userDataDir);
}

async function keepStartFailure(window, error) {
  const { attachBackgroundServiceEvidence, readBackgroundServiceStatus } =
    await import('./helpers/backgroundServiceEvidence.mjs');
  const status = await readBackgroundServiceStatus(window);
  if (status && status.state !== 'ok')
    error.message += `\nBackground service: ${JSON.stringify(status)}`;
  const userDataDir = dataDirs.get(window.context());
  if (userDataDir)
    await attachBackgroundServiceEvidence(test.info(), {
      window,
      owner: userDataDir,
      userDataDir,
      statusAtFailure: status,
    });
}

export class CanopyAppDriver {
  constructor(window) {
    this.window = window;
  }

  get #accel() {
    return process.platform === 'darwin' ? 'Meta' : 'Control';
  }

  async waitForShell(options = {}) {
    try {
      await this.#waitForShell(options);
    } catch (error) {
      await keepStartFailure(this.window, error).catch(() => undefined);
      throw error;
    }
  }

  async #waitForShell({ timeout }) {
    await this.window.waitForLoadState('domcontentloaded');
    const sidebar = this.window.getByTestId('app-sidebar');
    const legalGate = this.window.getByTestId('legal-consent-gate');
    await expect(sidebar.or(legalGate)).toBeVisible({ timeout });
    if (await legalGate.isVisible().catch(() => false)) {
      await this.acceptLegalConsent({ timeout });
    }
    await expect(sidebar).toBeVisible({
      timeout,
    });
  }

  async acceptLegalConsent(options = {}) {
    const { timeout = 30_000 } = options;
    const gate = this.window.getByTestId('legal-consent-gate');
    await expect(gate).toBeVisible({ timeout });
    await this.window.getByTestId('legal-consent-checkbox').check();
    await this.window.getByTestId('legal-consent-accept').click();
    await expect(gate).toBeHidden({ timeout });
  }

  async skipFirstRunImport(options = {}) {
    const { timeout = 30_000 } = options;
    const page = this.window.getByTestId('first-run-import-page');
    await expect(page).toBeVisible({ timeout });
    await page.getByTestId('first-run-import-skip').click();
    await expect(page).toBeHidden({ timeout });
  }

  async #openAccountMenu() {
    const menu = this.window.getByTestId('sidebar-account-menu');
    if (!(await menu.isVisible())) {
      await this.window.getByTestId('sidebar-account-row').click();
      await expect(menu).toBeVisible();
    }
    return menu;
  }

  async openMainPage() {
    await this.#blurActiveElement();
    await this.window.keyboard.press(`${this.#accel}+2`);
    await this.expectMainPage();
  }

  async openChatPage() {
    await this.#blurActiveElement();
    await this.window.keyboard.press(`${this.#accel}+3`);
    await this.expectChatPage();
  }

  async openHomeForProject(projectId) {
    await this.window.getByTestId('sidebar-create-task').click();
    const homePage = this.window.getByTestId('page-home');
    await expect(homePage.getByTestId('home-surface')).toBeVisible();
    if (projectId === 'cowork-default') {
      const clear = homePage.getByTestId('home-workspace-clear');
      if ((await clear.count()) > 0) {
        await clear.click();
      }
    } else {
      const picker = homePage.getByTestId('home-workspace-select');
      if ((await picker.count()) > 0) {
        await picker.click();
        await this.window
          .getByTestId(`home-workspace-option-${projectId}`)
          .click();
      }
    }
    await expect(homePage.getByTestId('home-surface')).toHaveAttribute(
      'data-workspace-selected',
      'true',
    );
    return homePage;
  }

  async #blurActiveElement() {
    await this.window.waitForFunction(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      return true;
    });
  }

  async openPipelinesPage() {
    await this.openWorkflowsTab('workflows-library');
    await this.expectPipelinesPage();
  }

  async openWorkflowsTab(tab) {
    const id =
      {
        runs: 'workflows',
        schedule: 'workflows-schedule',
        library: 'workflows-library',
      }[tab] ?? tab;
    await this.window.getByTestId('sidebar-nav-workflows').click();
    await expect(this.window.getByTestId('page-workflows')).toBeVisible();
    const tabButton = this.window.getByTestId(`workflows-tab-${id}`);
    await tabButton.click();
    await expect(tabButton).toHaveAttribute('aria-selected', 'true');
    await expect(
      this.window.getByTestId(
        id === 'workflows' ? 'page-workflows-runs' : `page-${id}`,
      ),
    ).toBeVisible();
  }

  workflowsLibraryPipelineRow(pipelineId, source = 'user') {
    return this.window.locator(
      `[data-testid="workflows-library-row"][data-row-key="pipeline:${source}:${pipelineId}"]`,
    );
  }

  workflowsLibraryAutomationRow(activityId) {
    return this.window.locator(
      `[data-testid="workflows-library-row"][data-row-key="automation:${activityId}"]`,
    );
  }

  async expandWorkflowsRunGroupHolding(runKey) {
    const group = this.window.locator(
      `[data-testid="workflows-run-group"][data-run-keys~="${runKey}"]`,
    );
    await expect(group.or(this.workflowsRunRow(runKey)).first()).toBeVisible({
      timeout: 30_000,
    });
    if ((await group.count()) === 0) return;
    if ((await group.getAttribute('aria-expanded')) !== 'true') {
      await group.getByTestId('workflows-run-group-name').click();
    }
    await expect(group).toHaveAttribute('aria-expanded', 'true');
  }

  workflowsRunRow(runKey) {
    return this.window.locator(
      `[data-testid="workflows-run-row"][data-run-key="${runKey}"]`,
    );
  }

  workflowsWatcherRunRow(watcherId) {
    return this.window.locator(
      `[data-testid="workflows-run-row"][data-run-key="watcher:${watcherId}"]`,
    );
  }

  workflowsLibraryRowByName(name) {
    return this.window.getByTestId('workflows-library-row').filter({
      has: this.window
        .getByTestId('workflows-library-name')
        .getByText(name, { exact: true }),
    });
  }

  async searchWorkflowsLibrary(query) {
    await this.window.getByTestId('workflows-library-search').fill(query);
  }

  async chooseWorkflowsLibraryFilter(facet, value) {
    const menu = this.window.getByTestId('workflows-library-filter-menu');
    await this.window.getByTestId('workflows-library-filter').click();
    await expect(menu).toBeVisible();
    await menu.getByTestId(`workflows-library-filter-${facet}`).click();
    const submenu = this.window.getByTestId(
      `workflows-library-filter-${facet}-menu`,
    );
    await expect(submenu).toBeVisible();
    const option =
      value === 'any'
        ? submenu.getByTestId(`workflows-library-filter-${facet}-any`)
        : facet === 'project'
          ? submenu.getByRole('menuitemradio', { name: value })
          : submenu.getByTestId(
              `workflows-library-filter-${facet}-option-${value}`,
            );
    await option.click();
    for (let attempt = 0; attempt < 3 && (await menu.isVisible()); attempt += 1)
      await this.window.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  }

  async chooseAuditTrailFilter(filter, value) {
    const testId = `audit-trail-${filter}-filter`;
    const optionId =
      value === 'all' ? `${testId}-any` : `${testId}-option-${value}`;
    const option = this.window.getByTestId(optionId);
    const filterMenu = this.window.getByTestId('audit-trail-filter');
    if (await filterMenu.isVisible()) {
      const menu = this.window.getByTestId('audit-trail-filter-menu');
      await filterMenu.click();
      await expect(menu).toBeVisible();
      await menu.getByTestId(testId).click();
      await this.window
        .getByTestId(`${testId}-menu`)
        .getByTestId(optionId)
        .click();
      for (
        let attempt = 0;
        attempt < 3 && (await menu.isVisible());
        attempt += 1
      )
        await this.window.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      return;
    }
    await this.window.getByTestId(testId).click();
    await expect(this.window.getByTestId(`${testId}-menu`)).toBeVisible();
    await option.click();
    await expect(this.window.getByTestId(`${testId}-menu`)).toBeHidden();
  }

  async openWorkflowsLibraryRow(row) {
    await row.getByTestId('workflows-library-name').click();
  }

  async chooseWorkflowsLibraryRowAction(row, action) {
    await row.getByTestId('workflows-library-menu').click();
    await this.window
      .getByTestId(`workflows-library-menu-item-${action}`)
      .click();
  }

  async startNewWorkflow(kind) {
    const direct = this.window.getByTestId('workflows-new-create');
    if (kind === 'build' && (await direct.count()) > 0) {
      await direct.first().click();
      return;
    }
    if ((await this.window.getByTestId('workflows-new').count()) === 0) {
      await this.openWorkflowsTab('workflows-schedule');
    }
    await this.window.getByTestId('workflows-new').first().click();
    await this.window.getByTestId(`workflows-new-${kind}`).click();
  }

  async openPipelineDispatchModal(pipelineName) {
    await openActivitySectionTab(this.window, WORKFLOW_RUNS_SECTION_ID);
    await pipelineDispatchButton(this.window).click();
    const modal = this.window.getByTestId('pipeline-trigger-modal-body');
    await expect(modal).toBeVisible();
    const pipeline = modal.getByRole('button', {
      name: pipelineName,
    });
    await expect(pipeline).toBeVisible();
    await pipeline.click();
    await expect(
      this.window.getByTestId('pipeline-trigger-modal-run'),
    ).toBeVisible();
    return modal;
  }

  async openPluginsPage() {
    await this.window.getByTestId('sidebar-nav-plugins').click();
    await this.expectPluginsPage();
  }

  async openAuditPage() {
    await this.window.getByTestId('sidebar-nav-audit').click();
    await this.expectAuditPage();
  }

  async openUsagePage() {
    await this.#openAccountMenu();
    await this.window.getByTestId('sidebar-account-menu-item-usage').click();
    await this.expectUsagePage();
  }

  async openStatisticsPage() {
    await this.window.getByTestId('sidebar-nav-statistics').click();
    await this.expectStatisticsPage();
  }

  async openAutomationsPage() {
    await this.openWorkflowsTab('workflows-library');
    await this.expectAutomationsPage();
  }

  async openWatchersPage() {
    await this.openWorkflowsTab('workflows');
  }

  async createMarketplaceAgent() {
    await this.window.getByTestId('plugins-add-custom-menu').click();
    await this.window.getByTestId('plugins-add-custom-agent').click();
    await expect(this.window.getByTestId('agent-model-modal')).toBeVisible();
  }

  async openLocalAgentShare(agentId) {
    const detail = this.window.getByTestId('local-agent-marketplace-detail');
    if (!(await detail.isVisible())) await this.openLocalAgentDetail(agentId);
    await expect(detail).toContainText(agentId);
    await this.window.getByTestId('plugins-entry-detail-share').click();
    await expect(this.window.getByTestId('share-agent-modal')).toBeVisible();
  }

  async deleteMarketplaceAgent(agentId) {
    const detail = this.window.getByTestId('local-agent-marketplace-detail');
    if (!(await detail.isVisible())) await this.openLocalAgentDetail(agentId);
    await expect(detail).toContainText(agentId);
    await this.window.getByTestId('local-agent-detail-delete').click();
  }

  async expectCreatedLocalAgentDetail(agentId) {
    const detail = this.window.getByTestId('local-agent-marketplace-detail');
    await expect(detail).toContainText(agentId);
    return detail;
  }

  async expectCreatedCustomizeDetail(name) {
    const detail = this.window.getByTestId('plugins-entry-detail-page');
    await expect(detail).toContainText(name);
    return detail;
  }

  async openLocalAgentDetail(agentId) {
    await this.window
      .getByTestId(`customize-row-agent:local:${agentId}`)
      .click();
    const detail = this.window.getByTestId('local-agent-marketplace-detail');
    await expect(detail).toBeVisible();
    return detail;
  }

  async closeMarketplaceEntryDetail() {
    await this.window
      .getByTestId('plugins-entry-detail-breadcrumb-root')
      .click();
    await expect(
      this.window.getByTestId('plugins-entry-detail-page'),
    ).toHaveCount(0);
  }

  async openEnvironmentsSettings() {
    await this.openSettings();
    await this.openSettingsSection('terminal');
    await expect(
      this.window.getByTestId('environments-new-environment'),
    ).toBeVisible();
  }

  async showSidebar() {
    const sidebar = this.window.getByTestId('app-sidebar');
    if (await sidebar.isVisible()) {
      return;
    }
    await this.window.getByTestId('sidebar-toggle').click();
    await expect(sidebar).toBeVisible();
  }

  async openAppAdvisorWindow(electronApp) {
    await this.window.getByTestId('sidebar-nav-app-advisor').click();
    let advisor;
    await expect
      .poll(
        async () => {
          for (const page of electronApp.windows()) {
            if (!page.url().includes('app-advisor')) continue;
            if (
              await page.getByTestId('app-advisor-workspace-surface').count()
            ) {
              advisor = page;
              return true;
            }
          }
          return false;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    await expect(
      advisor.getByTestId('app-advisor-workspace-loading'),
    ).toHaveCount(0, { timeout: 30_000 });
    await advisor.evaluate(() =>
      window.api.appAdvisor.openWindow({ layout: 'full', focus: true }),
    );
    await expect(advisor.getByTestId('app-advisor-nav')).toBeAttached();
    return advisor;
  }

  async selectWorktree(branchOrText, { panelWaitTimeoutMs } = {}) {
    const byWorktreeName = this.window.locator(
      `[data-testid="worktree-row"][data-worktree-name="${branchOrText}"]`,
    );
    const byWorktreeId = this.window.locator(
      `[data-testid="worktree-row"][data-worktree-id="${branchOrText}"]`,
    );
    const byBranch = this.window.locator(
      `[data-testid="worktree-row"][data-branch="${branchOrText}"]`,
    );
    const byVisibleText = this.window
      .getByTestId('worktree-row')
      .filter({ hasText: branchOrText });
    const exactRow = byWorktreeName.or(byWorktreeId).or(byBranch).first();
    const exactRowVisible = await exactRow
      .waitFor({ state: 'visible', timeout: 2_000 })
      .then(() => true)
      .catch(() => false);
    const row = exactRowVisible ? exactRow : byVisibleText.first();
    await row.evaluate((element) => {
      if (!(element instanceof HTMLElement)) {
        throw new Error('Expected a worktree row element');
      }
      element.click();
    });
    const selectedRowFrame = this.window
      .locator('[data-sidebar-selected-item]')
      .filter({ has: row });
    await expect(selectedRowFrame).toHaveCount(1);
    for (const id of ['worktree-part', 'panel-grid-root']) {
      const panel = this.window.getByTestId(id);
      if (panelWaitTimeoutMs === undefined) await expect(panel).toBeVisible();
      else
        await panel.waitFor({ state: 'visible', timeout: panelWaitTimeoutMs });
    }
  }

  workspaceHeader(name) {
    return this.window
      .locator(
        '[data-sidebar-workspace-id] [data-testid^="sidebar-project-header-"]',
      )
      .filter({ has: this.window.getByText(name, { exact: true }) });
  }

  workspaceHeaderLabel(name) {
    return this.workspaceHeader(name).getByText(name, { exact: true });
  }

  workspaceSettingsButton(name) {
    return this.workspaceHeader(name).getByLabel(`Settings for ${name}`);
  }

  async openSettings() {
    const directSettingsAction = this.window.getByTestId(
      'sidebar-account-action-settings',
    );
    if (await directSettingsAction.isVisible()) {
      await directSettingsAction.click();
    } else {
      await this.#openAccountMenu();
      await this.window
        .getByTestId('sidebar-account-menu-item-settings')
        .click();
    }
    await expect(this.window.getByTestId('settings-overlay')).toBeVisible();
  }

  async openRemoteControlDialog() {
    const menu = await this.#openAccountMenu();
    await menu.getByTestId('sidebar-account-menu-item-remote-control').click();
    await this.expectRemoteControlModal();
  }

  async closeSettings() {
    await this.window.getByTestId('settings-nav-back').click();
    await expect(this.window.getByTestId('settings-overlay')).toBeHidden();
  }

  async openSettingsSection(section) {
    await this.window.getByTestId(`settings-nav-${section}`).click();
    await this.expectSettingsSection(section);
  }

  async openAccountSettingsPage(page) {
    await this.window.getByTestId(`settings-nav-account-${page}`).click();
    await this.expectAccountSettingsPage(page);
  }

  async expectAccountSettingsPage(page) {
    const pageKey = `account/${page}`;
    await expect(
      this.window.locator(
        ['hosted-settings-content', 'hosted-settings-frame']
          .map(
            (testId) =>
              `[data-testid="${testId}"][data-hosted-settings-page="${pageKey}"]`,
          )
          .join(', '),
      ),
    ).toBeVisible();
    if (ACCOUNT_PAGES_WITH_DEVICE_SETTINGS.has(page)) {
      await expect(
        this.window.getByTestId(`account-device-settings-${page}`),
      ).toBeVisible();
    }
  }

  async openPluginsTab(tab) {
    await this.window.evaluate((target) => {
      const management = target === 'installed' || target === 'marketplaces';
      window.dispatchEvent(
        new CustomEvent(
          management
            ? 'canopy:plugins-open-management'
            : 'canopy:plugins-open-tab',
          {
            detail: management ? { section: target } : { tab: target },
          },
        ),
      );
    }, tab);
    await this.expectPluginsTab(tab);
  }

  async expectMainPage() {
    await expect(this.window.getByTestId('page-main')).toBeVisible();
  }

  async expectChatPage() {
    await expect(this.window.getByTestId('page-chat')).toBeVisible();
  }

  async expectPipelinesPage() {
    await expect(
      this.window.getByTestId('page-workflows-library'),
    ).toBeVisible();
  }

  async expectPluginsPage() {
    await expect(this.window.getByTestId('page-plugins')).toBeVisible();
    await expect(
      this.window.getByRole('heading', { name: 'Customize', exact: true }),
    ).toBeVisible();
  }

  async expectAuditPage() {
    await expect(this.window.getByTestId('page-audit')).toBeVisible();
    await expect(
      this.window.getByRole('heading', { name: 'Audit Trail' }),
    ).toBeVisible();
  }

  async expectUsagePage() {
    await expect(this.window.getByTestId('page-usage')).toBeVisible();
    await expect(
      this.window.getByRole('heading', { name: 'Usage' }),
    ).toBeVisible();
  }

  async expectStatisticsPage() {
    await expect(this.window.getByTestId('page-statistics')).toBeVisible();
    await expect(
      this.window.getByRole('heading', { name: 'Statistics', exact: true }),
    ).toBeVisible();
  }

  async expectAutomationsPage() {
    await expect(
      this.window.getByTestId('page-workflows-library'),
    ).toBeVisible();
  }

  async expectRemoteControlModal() {
    await expect(this.window.getByTestId('remote-control-modal')).toBeVisible();
    await expect(
      this.window.getByRole('heading', {
        name: 'Remote control',
        exact: true,
      }),
    ).toBeVisible();
  }

  async expectPluginsTab(tab) {
    const sources = tab === 'marketplace' || tab === 'marketplaces';
    await this.expectPluginsPage();
    if (sources) {
      await expect(
        this.window.getByTestId('marketplace-sources'),
      ).toBeVisible();
      return;
    }
    await expect(
      this.window
        .getByTestId('customize-mode-tabs')
        .getByRole('tab', { name: /^Installed/ }),
    ).toHaveAttribute('aria-selected', 'true');
  }

  async expectSettingsSection(section) {
    await expect(
      this.window.getByTestId(`settings-tab-${section}`),
    ).toBeVisible();
  }
}

export async function closePanelTab(
  window,
  panelId,
  { timeout = 30_000 } = {},
) {
  const tab = window.getByTestId(`panel-tab-${panelId}`);
  const close = window.getByTestId(`panel-tab-close-${panelId}`);
  const actionTimeout = process.platform === 'win32' ? 10_000 : 2_000;
  await expect(async () => {
    await tab.hover({ timeout: actionTimeout });
    await close.click({ timeout: actionTimeout });
  }).toPass({ timeout });
}

export async function windowSendStamp(window) {
  return window.evaluate(async () => {
    const { identityGeneration } = await window.api.workspaceContext.get();
    const startup = await window.api.waitForWorkspaceStartup();
    return {
      composerOwner: identityGeneration,
      composerRunId: startup?.composerRunId,
    };
  });
}

const CANDIDATE_PROBE_TIMEOUT_MS = 2_000;
const ROW_ACTION_CLICK_TIMEOUT_MS = 5_000;

export async function revealRowActions(window, control) {
  let revealed = null;
  await expect(async () => {
    const candidates = await control.all();
    expect(candidates.length).toBeGreaterThan(0);
    const diagnostics = [];
    for (const [index, candidate] of candidates.entries()) {
      let state = null;
      try {
        state = await candidate.evaluate(
          (node) => {
            const row = node.closest('.group\\/sidebar-item') ?? node;
            const rect = row.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
              row: {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
              },
              opacity: Number(style.opacity),
              pointerEvents: style.pointerEvents,
              visibility: style.visibility,
            };
          },
          undefined,
          { timeout: CANDIDATE_PROBE_TIMEOUT_MS },
        );
      } catch {
        diagnostics.push(`#${index}: unresolvable (detached or slow)`);
        continue;
      }

      const { row } = state;
      if (row.width === 0 || row.height === 0) {
        diagnostics.push(`#${index}: zero-sized row`);
        continue;
      }

      await window.mouse.move(row.x + 20, row.y + row.height / 2);

      let revealedState = null;
      try {
        revealedState = await candidate.evaluate(
          (node) => {
            const style = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            return {
              opacity: Number(style.opacity),
              pointerEvents: style.pointerEvents,
              visibility: style.visibility,
              inViewport:
                rect.bottom > 0 &&
                rect.right > 0 &&
                rect.top < window.innerHeight &&
                rect.left < window.innerWidth,
            };
          },
          undefined,
          { timeout: CANDIDATE_PROBE_TIMEOUT_MS },
        );
      } catch {
        diagnostics.push(`#${index}: unresolvable after hover`);
        continue;
      }

      if (
        revealedState.opacity > 0 &&
        revealedState.pointerEvents !== 'none' &&
        revealedState.visibility !== 'hidden' &&
        revealedState.inViewport
      ) {
        revealed = candidate;
        return;
      }
      diagnostics.push(
        `#${index}: row ${Math.round(row.x)},${Math.round(row.y)} ${Math.round(row.width)}x${Math.round(row.height)} → opacity=${revealedState.opacity} pointer-events=${revealedState.pointerEvents} visibility=${revealedState.visibility} inViewport=${revealedState.inViewport}`,
      );
    }
    throw new Error(
      `no sidebar row revealed the requested hover action. ${candidates.length} candidate(s) inspected:\n  ${diagnostics.join('\n  ')}`,
    );
  }).toPass({ timeout: 20_000 });
  return revealed;
}

export async function clickRowAction(window, control) {
  await expect(async () => {
    const revealed = await revealRowActions(window, control);
    await revealed.click({
      scroll: 'none',
      timeout: ROW_ACTION_CLICK_TIMEOUT_MS,
    });
  }).toPass({ timeout: 30_000 });
}

const WORKFLOW_EDIT_BACK_SELECTOR = [
  '[data-testid="workflow-edit-back"]',
  '[data-testid="pipeline-editor-back"]',
  '[data-testid="workflow-edit-toolbar-back"]',
].join(', ');
const WORKFLOW_EDIT_SAVE_SELECTOR = [
  '[data-testid="automations-form-submit"]',
  '[data-testid="pipeline-save"]',
  '[data-testid="workflow-edit-save"]',
].join(', ');

export async function workflowEditTarget(page) {
  return page.evaluate(
    () => window.__canopyNavigationTestApi?.workflowEdit() ?? null,
  );
}

function isWorkflowEditDraftTarget(target) {
  if (!target) return false;
  if (target.kind === 'automation-draft') return true;
  return (
    target.kind === 'pipeline' &&
    (target.pipelineId === null || target.pipelineId === undefined) &&
    !target.sharedRemoteId
  );
}

export async function saveWorkflowEdit(page, { timeout = 30_000 } = {}) {
  const shell = page.getByTestId('workflow-edit-shell');
  await expect(shell).toBeVisible();
  const draft = isWorkflowEditDraftTarget(await workflowEditTarget(page));
  const save = page.locator(WORKFLOW_EDIT_SAVE_SELECTOR).first();
  await expect(save).toBeEnabled();
  await save.click();
  if (draft) {
    await expect
      .poll(
        async () => isWorkflowEditDraftTarget(await workflowEditTarget(page)),
        { timeout },
      )
      .toBe(false);
  }
  await expect(shell).toHaveAttribute('data-dirty', 'false', { timeout });
  await expect(save).not.toHaveAttribute('aria-busy', 'true', { timeout });
}

async function discardWorkflowEditInWindow(page) {
  if (page.isClosed()) return;
  const dialog = page.getByTestId('workflows-unsaved-dialog');
  const shell = page.getByTestId('workflow-edit-shell');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await dialog.isVisible().catch(() => false)) {
      await page.getByTestId('workflows-unsaved-discard').click();
      await expect(dialog).toBeHidden({ timeout: 5_000 });
      continue;
    }
    const back = page.locator(WORKFLOW_EDIT_BACK_SELECTOR).first();
    const open =
      (await shell.isVisible().catch(() => false)) ||
      (await page
        .getByTestId('workflow-edit-not-found')
        .isVisible()
        .catch(() => false));
    if (!open || !(await back.isVisible().catch(() => false))) return;
    const before = JSON.stringify(await workflowEditTarget(page));
    await back.click({ timeout: 5_000 });
    await expect(async () => {
      const asked = await dialog.isVisible();
      const moved = JSON.stringify(await workflowEditTarget(page)) !== before;
      expect(asked || moved).toBe(true);
    }).toPass({ timeout: 5_000 });
  }
}

export async function discardWorkflowEditIfOpen(pageOrApp) {
  if (!pageOrApp) return;
  const pages =
    typeof pageOrApp.windows === 'function' ? pageOrApp.windows() : [pageOrApp];
  for (const page of pages) {
    if (page.isClosed()) continue;
    try {
      await discardWorkflowEditInWindow(page);
    } catch {}
    await page
      .evaluate(() => window.api?.appWindow?.setUnsavedChanges?.(false))
      .catch(() => undefined);
  }
}
