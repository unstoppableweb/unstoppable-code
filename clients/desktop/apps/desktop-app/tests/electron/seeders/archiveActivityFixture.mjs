// Deterministic archive/activity contention using the real lock and IPC handler.
// Shared by the durable archived-container spec and its visual evidence.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  ftruncateSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { CanopyAppDriver } from '../canopyApp.mjs';
import { seedDemoWorkspaces } from '../demoWorkspaces.mjs';
import {
  captureDaemonDryRunEvidence,
  closeCanopy,
  launchCanopy,
} from '../launchCanopy.mjs';
import { chatPanelLocator } from '../panelHarness.mjs';
import { seedWorktreeChat } from './seedWorktreeChat.mjs';
import { configureArchiveFixture } from './largeArchiveFixture.mjs';

function runGit(repoPath, args) {
  return execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
}
function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
function seedPreferences(userDataDir) {
  writeJson(path.join(userDataDir, 'preferences.json'), {
    version: 1,
    preferences: {
      onboardingCompleted: ['v1'],
      defaultWorktreeProvider: 'claude',
    },
  });
}

export function seedArchiveActivityFixture({
  userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-archive-activity-')),
  archivePayloadBytes = 0,
  includeIndependentWorkspace = false,
} = {}) {
  const seeded = seedDemoWorkspaces({
    userDataDir,
    apps: [
      'ts-pnpm-vite',
      ...(includeIndependentWorkspace ? ['ts-npm-next'] : []),
    ],
  });
  seedPreferences(userDataDir);
  const workspace = seeded.workspaces[0];
  configureArchiveFixture(userDataDir, workspace.id);
  const workspaceRoot = path.join(userDataDir, 'workspaces', workspace.id);
  const worktreesPath = path.join(workspaceRoot, 'worktrees.json');
  const worktrees = JSON.parse(readFileSync(worktreesPath, 'utf8'));
  const original = worktrees.worktrees[0];
  // Include local Git state in the retained container alongside the chat.
  const localPackagePath = path.join(workspace.worktreePath, 'package.json');
  writeFileSync(
    localPackagePath,
    `${readFileSync(localPackagePath, 'utf8')}\n`,
  );
  if (archivePayloadBytes > 0) {
    const payloadPath = path.join(
      workspace.worktreePath,
      'archive-payload.bin',
    );
    const handle = openSync(payloadPath, 'w');
    try {
      ftruncateSync(handle, archivePayloadBytes);
    } finally {
      closeSync(handle);
    }
  }
  const otherId = 'activity-other';
  const otherPath = path.join(workspaceRoot, 'worktrees', otherId);
  runGit(workspace.repoPath, [
    'worktree',
    'add',
    '-b',
    'feature/activity-other',
    otherPath,
  ]);
  worktrees.worktrees.push({
    ...original,
    id: otherId,
    branchName: 'feature/activity-other',
    createdAt: new Date().toISOString(),
  });
  writeJson(worktreesPath, worktrees);
  for (const id of [original.id, otherId]) {
    seedWorktreeChat({
      userDataDir,
      workspaceId: workspace.id,
      worktreeId: id,
      providerType: 'claude',
      tabs: [
        {
          id: `${id}-chat`,
          title: `${id} retained chat`,
          model: 'opus[1m]',
        },
      ],
    });
  }
  return {
    userDataDir,
    workspace,
    workspaceRoot,
    worktreesPath,
    original,
    otherId,
    independentWorkspace: seeded.workspaces[1] ?? null,
  };
}

export async function launchArchiveActivityFixture(
  queueBackgroundActivity = true,
  {
    buildKind,
    activityMode = 'queued-touch',
    holdArchiveAtCapture = false,
    preloadSibling = true,
    archivePayloadBytes = 0,
    env,
  } = {},
) {
  const seededFixture = seedArchiveActivityFixture({ archivePayloadBytes });
  const {
    userDataDir,
    workspace,
    workspaceRoot,
    worktreesPath,
    original,
    otherId,
  } = seededFixture;
  const launched = await launchCanopy({ userDataDir, buildKind, env });
  const { electronApp } = launched;
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openMainPage();
    if (preloadSibling) {
      // Most archive regressions keep their original eager fixture behavior.
      // Responsiveness coverage disables this so navigation also proves cold
      // sibling hydration while archive capture remains held.
      await app.selectWorktree(otherId);
      await expect(chatPanelLocator(window)).toBeVisible();
    }
    await app.selectWorktree(original.id);
    await expect(chatPanelLocator(window)).toBeVisible();
    if (buildKind !== 'production')
      await electronApp.evaluate(
        async (
          { ipcMain },
          { queueActivity, activityMode, scope, holdArchiveAtCapture },
        ) => {
          globalThis.__restoreArchiveActivityOverrides?.();
          const b2Override = globalThis.__CANOPY_E2E_B2_OVERRIDE__;
          const useB2Override = Boolean(
            b2Override && typeof b2Override.overrideInvoke === 'function',
          );
          const b2Bridge = globalThis.__CANOPY_E2E_B2_EVALUATE__;
          const localActivity = globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
          const useB2Activity = Boolean(
            b2Bridge && typeof b2Bridge.evaluate === 'function',
          );
          const evalInB2 = async (fn, arg) => {
            const response = await b2Bridge.evaluate({
              source: fn.toString(),
              arg,
            });
            if (!response?.ok) {
              const error = new Error(
                response?.error?.message ?? 'B2 evaluation failed',
              );
              if (response?.error?.name) error.name = response.error.name;
              throw error;
            }
            return response.value;
          };

          if (useB2Activity) {
            const hasB2Activity = await evalInB2(() =>
              Boolean(globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__),
            );
            if (!hasB2Activity) {
              throw new Error('Archive/activity test seam is unavailable');
            }
          } else if (!localActivity) {
            throw new Error('Archive/activity test seam is unavailable');
          }

          if (
            !useB2Override &&
            typeof ipcMain._invokeHandlers.get('worktree:archive') !==
              'function'
          ) {
            throw new Error('Archive/activity test seam is unavailable');
          }

          const restores = [];
          const rollbackRestores = () => {
            while (restores.length > 0) {
              const fn = restores.pop();
              try {
                fn?.();
              } catch {
                // Best-effort rollback of earlier overrides.
              }
            }
          };
          const wrapInvoke = (channel, wrapper, { optional = false } = {}) => {
            if (useB2Override) {
              try {
                const restore = b2Override.overrideInvoke(
                  channel,
                  (forward, event, ...args) => wrapper(forward, event, ...args),
                );
                restores.push(restore);
                return restore;
              } catch (error) {
                if (
                  optional &&
                  error instanceof Error &&
                  error.message.includes('non-manifest')
                ) {
                  return null;
                }
                throw error;
              }
            }
            const original = ipcMain._invokeHandlers.get(channel);
            if (typeof original !== 'function') {
              if (optional) return null;
              throw new Error('Archive/activity test seam is unavailable');
            }
            const wrapped = (event, ...args) =>
              wrapper(original, event, ...args);
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, wrapped);
            const installed = ipcMain._invokeHandlers.get(channel);
            let restored = false;
            const restore = () => {
              if (restored) return;
              restored = true;
              if (ipcMain._invokeHandlers.get(channel) === installed) {
                ipcMain.removeHandler(channel);
                ipcMain.handle(channel, original);
              }
            };
            restores.push(restore);
            return restore;
          };

          const observation = {
            entered: false,
            completed: false,
            touchCompleted: !queueActivity,
            touchCompletedBeforeArchive: false,
            captureBarrierEntered: false,
            modelChangeEntered: false,
            modelChangeCompleted: false,
          };
          globalThis.__archiveActivityObservation = observation;
          let releaseCaptureBarrier = () => {};
          const captureBarrier = new Promise((resolve) => {
            releaseCaptureBarrier = resolve;
          });
          globalThis.__releaseArchiveActivityBarrier = async () => {
            releaseCaptureBarrier();
            if (useB2Activity) {
              await evalInB2(() => {
                globalThis.__archiveActivityB2State?.releaseBarrier?.();
              }).catch(() => undefined);
            }
          };

          let releaseAdmission = () => {};
          const targetsScope = (name, args) => {
            if (name === 'captureStorageScope') {
              return (
                args[0]?.projectId === scope.projectId &&
                args[0]?.worktreeId === scope.worktreeId
              );
            }
            return args[0] === scope.projectId && args[1] === scope.worktreeId;
          };

          try {
            wrapInvoke(
              'chat:model-change',
              async (invoke, event, ...args) => {
                observation.modelChangeEntered = true;
                try {
                  const result = await invoke(event, ...args);
                  observation.modelChangeResult = result;
                  return result;
                } catch (error) {
                  observation.modelChangeError = String(error);
                  throw error;
                } finally {
                  observation.modelChangeCompleted = true;
                }
              },
              { optional: true },
            );

            wrapInvoke('worktree:archive', async (invoke, event, ...args) => {
              if (useB2Activity) {
                if (holdArchiveAtCapture) {
                  await evalInB2((targetScope) => {
                    const activity =
                      globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
                    const state = globalThis.__archiveActivityB2State;
                    const service = activity.getChatStateService();
                    const originalCapture =
                      service.captureStorageScope.bind(service);
                    let held = false;
                    service.captureStorageScope = async (...captureArgs) => {
                      if (
                        !held &&
                        captureArgs[0]?.projectId === targetScope.projectId &&
                        captureArgs[0]?.worktreeId === targetScope.worktreeId
                      ) {
                        held = true;
                        state.markCaptureEntered(true);
                        await state.captureBarrier;
                      }
                      return originalCapture(...captureArgs);
                    };
                  }, scope);
                  void evalInB2(
                    () =>
                      globalThis.__archiveActivityB2State
                        ?.captureEnteredPromise,
                  )
                    .then((entered) => {
                      if (entered) observation.captureBarrierEntered = true;
                    })
                    .catch(() => undefined);
                }

                if (
                  ['provider-commit', 'settings-commit'].includes(activityMode)
                ) {
                  await evalInB2(
                    async ({ scope: targetScope, activityMode: mode }) => {
                      const activity =
                        globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
                      const state = globalThis.__archiveActivityB2State;
                      const service = activity.getChatStateService();
                      const repository = service.repository;
                      const originalObserver = repository.onCommit;
                      let releaseCommit;
                      let commitReady;
                      const gate = new Promise((resolve) => {
                        releaseCommit = resolve;
                      });
                      const ready = new Promise((resolve) => {
                        commitReady = resolve;
                      });
                      state.releaseCommit = releaseCommit;
                      let first = true;
                      repository.setCommitListener(async (commit) => {
                        if (
                          first &&
                          commit.projectId === targetScope.projectId &&
                          commit.worktreeId === targetScope.worktreeId
                        ) {
                          first = false;
                          commitReady();
                          await gate;
                        }
                        const realNow = Date.now;
                        let pending;
                        try {
                          Date.now = () => realNow() + 121_000;
                          pending = originalObserver(commit);
                        } finally {
                          Date.now = realNow;
                        }
                        await pending;
                      });
                      for (const name of [
                        'flushScope',
                        'flushScopeForArchivedContainerCaptureDuringDeletion',
                        'captureStorageScope',
                      ]) {
                        const originalFlush = service[name].bind(service);
                        service[name] = (...flushArgs) => {
                          const matches =
                            name === 'captureStorageScope'
                              ? flushArgs[0]?.projectId ===
                                  targetScope.projectId &&
                                flushArgs[0]?.worktreeId ===
                                  targetScope.worktreeId
                              : flushArgs[0] === targetScope.projectId &&
                                flushArgs[1] === targetScope.worktreeId;
                          if (matches && state.entered) {
                            state.captureEntered = true;
                            releaseCommit();
                          }
                          return originalFlush(...flushArgs);
                        };
                      }
                      const writer =
                        mode === 'provider-commit'
                          ? service.ingestProviderEvent({
                              ...targetScope,
                              chatId: `${targetScope.worktreeId}-chat`,
                              mutationId: 'archive-provider-commit',
                              data: {
                                type: 'claude_terminal_transcript_sync',
                                messages: [
                                  {
                                    id: 'archive-provider-message',
                                    role: 'assistant',
                                    blocks: [
                                      {
                                        type: 'text',
                                        text: 'Provider output retained during deletion',
                                      },
                                    ],
                                    timestamp: Date.now(),
                                  },
                                ],
                              },
                            })
                          : service.command({
                              schemaVersion: 1,
                              commandId: 'archive-settings-commit',
                              ...targetScope,
                              command: {
                                type: 'chat.patch_tab_settings',
                                tabId: `${targetScope.worktreeId}-chat`,
                                patch: { title: 'Renamed before deletion' },
                              },
                            });
                      state.writerDonePromise = writer
                        .then(() => ({
                          touchCompleted: true,
                          captureEntered: state.captureEntered,
                        }))
                        .catch((error) => ({
                          error: String(error),
                          captureEntered: state.captureEntered,
                        }));
                      await ready;
                      state.entered = true;
                    },
                    { scope, activityMode },
                  );
                  observation.commitEntered = true;
                  observation.entered = true;
                  void evalInB2(
                    () =>
                      globalThis.__archiveActivityB2State?.writerDonePromise,
                  )
                    .then((outcome) => {
                      if (outcome?.captureEntered) {
                        observation.captureEntered = true;
                      }
                      if (outcome?.error) observation.error = outcome.error;
                      else if (outcome?.touchCompleted)
                        observation.touchCompleted = true;
                    })
                    .catch((error) => {
                      observation.error = String(error);
                    });
                  const archive = invoke(event, ...args);
                  if (activityMode === 'settings-commit') {
                    await new Promise((resolve) => setImmediate(resolve));
                    await evalInB2(() => {
                      globalThis.__archiveActivityB2State?.releaseCommit?.();
                    });
                  }
                  const result = await archive;
                  const captureEntered = await evalInB2(() =>
                    Boolean(
                      globalThis.__archiveActivityB2State?.captureEntered,
                    ),
                  ).catch(() => false);
                  if (captureEntered) observation.captureEntered = true;
                  observation.completed = true;
                  return result;
                }

                if (queueActivity && activityMode === 'admitted') {
                  observation.entered = true;
                  setImmediate(() => {
                    void evalInB2(() => {
                      globalThis.__archiveActivityB2State?.releaseAdmission?.();
                    }).catch((error) => {
                      observation.error = String(error);
                    });
                  });
                  const result = await invoke(event, ...args);
                  observation.completed = true;
                  return result;
                }

                if (queueActivity) {
                  await evalInB2((targetScope) => {
                    const activity =
                      globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
                    const state = globalThis.__archiveActivityB2State;
                    const { AsyncResource } =
                      process.getBuiltinModule('node:async_hooks');
                    const background = new AsyncResource(
                      'archive-background-activity',
                    );
                    let resolveTouchDone = () => {};
                    state.touchDonePromise = new Promise((resolve) => {
                      resolveTouchDone = resolve;
                    });
                    const service = activity.getChatStateService();
                    let queued = false;
                    for (const name of ['flushScope', 'captureStorageScope']) {
                      const originalCapture = service[name].bind(service);
                      service[name] = async (...captureArgs) => {
                        const matches =
                          name === 'captureStorageScope'
                            ? captureArgs[0]?.projectId ===
                                targetScope.projectId &&
                              captureArgs[0]?.worktreeId ===
                                targetScope.worktreeId
                            : captureArgs[0] === targetScope.projectId &&
                              captureArgs[1] === targetScope.worktreeId;
                        if (!queued && matches) {
                          queued = true;
                          void background
                            .runInAsyncScope(() =>
                              activity.touchWorkspaceTarget(
                                targetScope.projectId,
                                targetScope.worktreeId,
                                Date.now() + 61_000,
                              ),
                            )
                            .then(() => {
                              resolveTouchDone({ touchCompleted: true });
                            })
                            .catch((error) => {
                              resolveTouchDone({ error: String(error) });
                            });
                          await new Promise((resolve) => setImmediate(resolve));
                        }
                        return originalCapture(...captureArgs);
                      };
                    }
                  }, scope);
                  void evalInB2(
                    () => globalThis.__archiveActivityB2State?.touchDonePromise,
                  )
                    .then((outcome) => {
                      if (outcome?.error) {
                        observation.error = outcome.error;
                        return;
                      }
                      observation.touchCompletedBeforeArchive =
                        !observation.completed;
                      observation.touchCompleted = true;
                    })
                    .catch((error) => {
                      observation.error = String(error);
                    });
                }

                observation.entered = true;
                const result = await invoke(event, ...args);
                observation.completed = true;
                return result;
              }

              const activity = localActivity;
              const { AsyncResource } =
                process.getBuiltinModule('node:async_hooks');
              // Construct outside the archive's AsyncLocalStorage context, just
              // like terminal output arriving while an archive is in progress.
              const background = new AsyncResource(
                'archive-background-activity',
              );

              if (holdArchiveAtCapture) {
                const service = activity.getChatStateService();
                const originalCapture =
                  service.captureStorageScope.bind(service);
                let held = false;
                service.captureStorageScope = async (...captureArgs) => {
                  if (
                    !held &&
                    targetsScope('captureStorageScope', captureArgs)
                  ) {
                    held = true;
                    observation.captureBarrierEntered = true;
                    await captureBarrier;
                  }
                  return originalCapture(...captureArgs);
                };
              }
              if (
                ['provider-commit', 'settings-commit'].includes(activityMode)
              ) {
                const service = activity.getChatStateService();
                const repository = service.repository;
                const originalObserver = repository.onCommit;
                let releaseCommit;
                let commitReady;
                const gate = new Promise((resolve) => {
                  releaseCommit = resolve;
                });
                const ready = new Promise((resolve) => {
                  commitReady = resolve;
                });
                let first = true;
                repository.setCommitListener(async (commit) => {
                  if (
                    first &&
                    commit.projectId === scope.projectId &&
                    commit.worktreeId === scope.worktreeId
                  ) {
                    first = false;
                    observation.commitEntered = true;
                    commitReady();
                    await gate;
                  }
                  // Exercise the real observer outside its minute-long coalescing
                  // interval, without advancing the rest of the app's clock.
                  const realNow = Date.now;
                  let pending;
                  try {
                    Date.now = () => realNow() + 121_000;
                    pending = originalObserver(commit);
                  } finally {
                    Date.now = realNow;
                  }
                  await pending;
                });
                for (const name of [
                  'flushScope',
                  'flushScopeForArchivedContainerCaptureDuringDeletion',
                  'captureStorageScope',
                ]) {
                  const originalFlush = service[name].bind(service);
                  service[name] = (...flushArgs) => {
                    if (targetsScope(name, flushArgs) && observation.entered) {
                      observation.captureEntered = true;
                      releaseCommit();
                    }
                    return originalFlush(...flushArgs);
                  };
                }
                const writer =
                  activityMode === 'provider-commit'
                    ? service.ingestProviderEvent({
                        ...scope,
                        chatId: `${scope.worktreeId}-chat`,
                        mutationId: 'archive-provider-commit',
                        data: {
                          type: 'claude_terminal_transcript_sync',
                          messages: [
                            {
                              id: 'archive-provider-message',
                              role: 'assistant',
                              blocks: [
                                {
                                  type: 'text',
                                  text: 'Provider output retained during deletion',
                                },
                              ],
                              timestamp: Date.now(),
                            },
                          ],
                        },
                      })
                    : service.command({
                        schemaVersion: 1,
                        commandId: 'archive-settings-commit',
                        ...scope,
                        command: {
                          type: 'chat.patch_tab_settings',
                          tabId: `${scope.worktreeId}-chat`,
                          patch: { title: 'Renamed before deletion' },
                        },
                      });
                void writer
                  .then(() => {
                    observation.touchCompleted = true;
                  })
                  .catch((error) => {
                    observation.error = String(error);
                  });
                await ready;
                observation.entered = true;
                const archive = invoke(event, ...args);
                if (activityMode === 'settings-commit') {
                  // Settings commands hold a runtime-start reservation until
                  // their commit observer returns. Archive drains that
                  // reservation before capture, so release this held commit
                  // after the archive request enters, not from a capture hook.
                  await new Promise((resolve) => setImmediate(resolve));
                  releaseCommit();
                }
                const result = await archive;
                observation.completed = true;
                return result;
              }
              if (queueActivity && activityMode === 'admitted') {
                observation.entered = true;
                setImmediate(releaseAdmission);
                const result = await invoke(event, ...args);
                observation.completed = true;
                return result;
              }
              if (queueActivity) {
                // Queue external activity once archive capture actually holds
                // the project lock, rather than adding an artificial outer lock
                // around the entire IPC handler (including admission drain).
                const service = activity.getChatStateService();
                let queued = false;
                for (const name of ['flushScope', 'captureStorageScope']) {
                  const originalCapture = service[name].bind(service);
                  service[name] = async (...captureArgs) => {
                    if (!queued && targetsScope(name, captureArgs)) {
                      queued = true;
                      void background
                        .runInAsyncScope(() =>
                          activity.touchWorkspaceTarget(
                            scope.projectId,
                            scope.worktreeId,
                            Date.now() + 61_000,
                          ),
                        )
                        .then(() => {
                          observation.touchCompletedBeforeArchive =
                            !observation.completed;
                          observation.touchCompleted = true;
                        });
                      await new Promise((resolve) => setImmediate(resolve));
                    }
                    return originalCapture(...captureArgs);
                  };
                }
              }
              observation.entered = true;
              const result = await invoke(event, ...args);
              observation.completed = true;
              return result;
            });

            if (useB2Activity) {
              await evalInB2(
                ({
                  scope: targetScope,
                  queueActivity: qa,
                  activityMode: mode,
                }) => {
                  const activity = globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
                  let releaseCapture = () => {};
                  const captureBarrierPromise = new Promise((resolve) => {
                    releaseCapture = resolve;
                  });
                  let markCaptureEntered = () => {};
                  const captureEnteredPromise = new Promise((resolve) => {
                    markCaptureEntered = resolve;
                  });
                  let releaseAdm = () => {};
                  let resolveAdmittedDone = () => {};
                  const admittedDonePromise = new Promise((resolve) => {
                    resolveAdmittedDone = resolve;
                  });
                  const state = {
                    entered: false,
                    captureBarrier: captureBarrierPromise,
                    releaseCapture,
                    releaseBarrier: () => {
                      markCaptureEntered(false);
                      releaseCapture();
                    },
                    markCaptureEntered,
                    captureEnteredPromise,
                    releaseAdmission: () => releaseAdm(),
                    admittedDonePromise,
                    releaseCommit: () => {},
                    captureEntered: false,
                    touchDonePromise: Promise.resolve(),
                    writerDonePromise: Promise.resolve({}),
                  };
                  globalThis.__archiveActivityB2State = state;
                  if (qa && mode === 'admitted') {
                    const admissionGate = new Promise((resolve) => {
                      releaseAdm = resolve;
                    });
                    void activity
                      .getChatStateService()
                      .runWithScopeActivity(targetScope, async () => {
                        await admissionGate;
                        await activity.touchWorkspaceTarget(
                          targetScope.projectId,
                          targetScope.worktreeId,
                          Date.now() + 61_000,
                        );
                        resolveAdmittedDone({ touchCompleted: true });
                      })
                      .catch((error) => {
                        resolveAdmittedDone({ error: String(error) });
                      });
                  }
                },
                { scope, queueActivity, activityMode },
              );
              if (queueActivity && activityMode === 'admitted') {
                void evalInB2(
                  () =>
                    globalThis.__archiveActivityB2State?.admittedDonePromise,
                )
                  .then((outcome) => {
                    if (outcome?.error) observation.error = outcome.error;
                    else if (outcome?.touchCompleted)
                      observation.touchCompleted = true;
                  })
                  .catch((error) => {
                    observation.error = String(error);
                  });
              }
            } else if (queueActivity && activityMode === 'admitted') {
              const admissionGate = new Promise((resolve) => {
                releaseAdmission = resolve;
              });
              void localActivity
                .getChatStateService()
                .runWithScopeActivity(scope, async () => {
                  await admissionGate;
                  await localActivity.touchWorkspaceTarget(
                    scope.projectId,
                    scope.worktreeId,
                    Date.now() + 61_000,
                  );
                  observation.touchCompleted = true;
                })
                .catch((error) => {
                  observation.error = String(error);
                });
            }

            let restoredAll = false;
            globalThis.__restoreArchiveActivityOverrides = () => {
              if (restoredAll) return;
              restoredAll = true;
              try {
                rollbackRestores();
              } finally {
                delete globalThis.__restoreArchiveActivityOverrides;
              }
            };
          } catch (error) {
            rollbackRestores();
            throw error;
          }
        },
        {
          queueActivity: queueBackgroundActivity,
          activityMode,
          holdArchiveAtCapture,
          scope: { projectId: workspace.id, worktreeId: original.id },
        },
      );
    return {
      electronApp,
      userDataDir,
      window,
      app,
      workspace,
      workspaceRoot,
      worktreesPath,
      original,
      otherId,
      buildKind,
      supervisedTreePid: launched.supervisedTreePid,
    };
  } catch (error) {
    await closeCanopy(electronApp, userDataDir);
    throw error;
  }
}

export async function releaseArchiveActivityBarrier(electronApp) {
  await electronApp.evaluate(async () => {
    await globalThis.__releaseArchiveActivityBarrier?.();
  });
}

export async function restoreArchiveActivityOverrides(electronApp) {
  await electronApp.evaluate(() => {
    globalThis.__restoreArchiveActivityOverrides?.();
  });
}

export async function installArchiveCaptureBarrier(
  electronApp,
  { projectId, worktreeId },
) {
  await electronApp.evaluate(
    async ({ ipcMain }, scope) => {
      globalThis.__restoreArchiveActivityOverrides?.();
      const b2Override = globalThis.__CANOPY_E2E_B2_OVERRIDE__;
      const useB2Override = Boolean(
        b2Override && typeof b2Override.overrideInvoke === 'function',
      );
      const b2Bridge = globalThis.__CANOPY_E2E_B2_EVALUATE__;
      const localActivity = globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
      const useB2Activity = Boolean(
        b2Bridge && typeof b2Bridge.evaluate === 'function',
      );
      const evalInB2 = async (fn, arg) => {
        const response = await b2Bridge.evaluate({
          source: fn.toString(),
          arg,
        });
        if (!response?.ok) {
          const error = new Error(
            response?.error?.message ?? 'B2 evaluation failed',
          );
          if (response?.error?.name) error.name = response.error.name;
          throw error;
        }
        return response.value;
      };

      if (useB2Activity) {
        const hasB2Activity = await evalInB2(() =>
          Boolean(globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__),
        );
        if (!hasB2Activity) {
          throw new Error('Archive/activity performance seam is unavailable');
        }
      } else if (!localActivity) {
        throw new Error('Archive/activity performance seam is unavailable');
      }

      if (
        !useB2Override &&
        typeof ipcMain._invokeHandlers.get('worktree:archive') !== 'function'
      ) {
        throw new Error('Archive/activity performance seam is unavailable');
      }

      const restores = [];
      const rollbackRestores = () => {
        while (restores.length > 0) {
          const fn = restores.pop();
          try {
            fn?.();
          } catch {
            // Best-effort rollback of earlier overrides.
          }
        }
      };
      const wrapInvoke = (channel, wrapper, { optional = false } = {}) => {
        if (useB2Override) {
          try {
            const restore = b2Override.overrideInvoke(
              channel,
              (forward, event, ...args) => wrapper(forward, event, ...args),
            );
            restores.push(restore);
            return restore;
          } catch (error) {
            if (
              optional &&
              error instanceof Error &&
              error.message.includes('non-manifest')
            ) {
              return null;
            }
            throw error;
          }
        }
        const original = ipcMain._invokeHandlers.get(channel);
        if (typeof original !== 'function') {
          if (optional) return null;
          throw new Error('Archive/activity performance seam is unavailable');
        }
        const wrapped = (event, ...args) => wrapper(original, event, ...args);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, wrapped);
        const installed = ipcMain._invokeHandlers.get(channel);
        let restored = false;
        const restore = () => {
          if (restored) return;
          restored = true;
          if (ipcMain._invokeHandlers.get(channel) === installed) {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, original);
          }
        };
        restores.push(restore);
        return restore;
      };

      const observation = {
        entered: false,
        completed: false,
        captureBarrierEntered: false,
        modelChangeEntered: false,
        modelChangeCompleted: false,
      };
      globalThis.__archiveActivityObservation = observation;
      let releaseCaptureBarrier = () => {};
      const captureBarrier = new Promise((resolve) => {
        releaseCaptureBarrier = resolve;
      });
      if (useB2Activity) {
        await evalInB2(() => {
          let releaseCapture = () => {};
          const captureBarrierPromise = new Promise((resolve) => {
            releaseCapture = resolve;
          });
          let markCaptureEntered = () => {};
          const captureEnteredPromise = new Promise((resolve) => {
            markCaptureEntered = resolve;
          });
          globalThis.__archiveActivityB2State = {
            captureBarrier: captureBarrierPromise,
            releaseCapture,
            releaseBarrier: () => {
              markCaptureEntered(false);
              releaseCapture();
            },
            markCaptureEntered,
            captureEnteredPromise,
          };
        });
      }
      globalThis.__releaseArchiveActivityBarrier = async () => {
        releaseCaptureBarrier();
        if (useB2Activity) {
          await evalInB2(() => {
            globalThis.__archiveActivityB2State?.releaseBarrier?.();
          }).catch(() => undefined);
        }
      };

      try {
        wrapInvoke(
          'chat:model-change',
          async (invoke, event, ...args) => {
            observation.modelChangeEntered = true;
            try {
              const result = await invoke(event, ...args);
              observation.modelChangeResult = result;
              return result;
            } catch (error) {
              observation.modelChangeError = String(error);
              throw error;
            } finally {
              observation.modelChangeCompleted = true;
            }
          },
          { optional: true },
        );

        wrapInvoke('worktree:archive', async (invoke, event, ...args) => {
          if (useB2Activity) {
            await evalInB2((targetScope) => {
              const activity = globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
              const state = globalThis.__archiveActivityB2State;
              const service = activity.getChatStateService();
              const originalCapture = service.captureStorageScope.bind(service);
              let held = false;
              service.captureStorageScope = async (...captureArgs) => {
                const requestScope = captureArgs[0];
                if (
                  !held &&
                  requestScope?.projectId === targetScope.projectId &&
                  requestScope?.worktreeId === targetScope.worktreeId
                ) {
                  held = true;
                  state.markCaptureEntered(true);
                  await state.captureBarrier;
                }
                return originalCapture(...captureArgs);
              };
            }, scope);
            void evalInB2(
              () => globalThis.__archiveActivityB2State?.captureEnteredPromise,
            )
              .then((entered) => {
                if (entered) observation.captureBarrierEntered = true;
              })
              .catch(() => undefined);
          } else {
            const service = localActivity.getChatStateService();
            const originalCapture = service.captureStorageScope.bind(service);
            let held = false;
            service.captureStorageScope = async (...captureArgs) => {
              const requestScope = captureArgs[0];
              if (
                !held &&
                requestScope?.projectId === scope.projectId &&
                requestScope?.worktreeId === scope.worktreeId
              ) {
                held = true;
                observation.captureBarrierEntered = true;
                await captureBarrier;
              }
              return originalCapture(...captureArgs);
            };
          }
          observation.entered = true;
          try {
            return await invoke(event, ...args);
          } finally {
            observation.completed = true;
          }
        });

        let restoredAll = false;
        globalThis.__restoreArchiveActivityOverrides = () => {
          if (restoredAll) return;
          restoredAll = true;
          try {
            rollbackRestores();
          } finally {
            delete globalThis.__restoreArchiveActivityOverrides;
          }
        };
      } catch (error) {
        rollbackRestores();
        throw error;
      }
    },
    { projectId, worktreeId },
  );
}

export async function commitArchiveSiblingProviderMarker(
  electronApp,
  { projectId, worktreeId, chatId, text },
) {
  await electronApp.evaluate(
    async (_electron, marker) => {
      const ingest = async (payload) => {
        const activity = globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__;
        if (!activity) {
          throw new Error('Archive/activity workspace seam is unavailable');
        }
        await activity.getChatStateService().ingestProviderEvent({
          projectId: payload.projectId,
          worktreeId: payload.worktreeId,
          chatId: payload.chatId,
          mutationId: `archive-sibling-${Date.now()}`,
          data: {
            type: 'claude_terminal_transcript_sync',
            messages: [
              {
                id: `archive-sibling-message-${Date.now()}`,
                role: 'assistant',
                blocks: [{ type: 'text', text: payload.text }],
                timestamp: Date.now(),
              },
            ],
          },
        });
      };
      const b2Bridge = globalThis.__CANOPY_E2E_B2_EVALUATE__;
      if (b2Bridge && typeof b2Bridge.evaluate === 'function') {
        const response = await b2Bridge.evaluate({
          source: ingest.toString(),
          arg: marker,
        });
        if (!response?.ok) {
          const error = new Error(
            response?.error?.message ?? 'B2 evaluation failed',
          );
          if (response?.error?.name) error.name = response.error.name;
          throw error;
        }
        return;
      }
      if (globalThis.__CANOPY_E2E_WORKSPACE_ACTIVITY__) {
        await ingest(marker);
        return;
      }
      throw new Error('Archive/activity workspace seam is unavailable');
    },
    { projectId, worktreeId, chatId, text },
  );
}

export async function deleteArchiveActivityWorktree({
  window,
  electronApp,
  original,
  workspace,
  buildKind,
}) {
  const worktreeName = original.displayName ?? original.id;
  const archiveRow = window.locator(
    `[data-testid="worktree-row"][data-worktree-name="${worktreeName}"]${workspace ? `[data-project-id="${workspace.id}"]` : ''}`,
  );
  await archiveRow.hover();
  await archiveRow.getByTestId('worktree-actions-menu-button').click();
  await window.getByTestId('worktree-actions-menu-delete').click();
  const dialog = window.getByRole('dialog', { name: /^Delete worktree/ });
  // A known clean/done worktree can delete directly. Otherwise confirm its
  // branch handling; only then check authoritative completion in the caller.
  await expect
    .poll(
      async () =>
        (await dialog.isVisible()) || (await archiveRow.count()) === 0,
    )
    .toBe(true);
  if (await dialog.isVisible()) {
    if (buildKind === 'production') {
      // Automation-only test IDs are absent from the release bundle.
      // The branch switch keeps the local branch by default.
      await dialog
        .getByRole('button', { name: 'Delete worktree', exact: true })
        .click();
    } else {
      await dialog.getByTestId('worktree-removal-preserve-branch').click();
    }
  }
  if (buildKind !== 'production')
    await expect
      .poll(() =>
        electronApp.evaluate(
          () => globalThis.__archiveActivityObservation.entered,
        ),
      )
      .toBe(true);
  return archiveRow;
}

export async function closeArchiveActivityFixture({
  electronApp,
  userDataDir,
}) {
  await releaseArchiveActivityBarrier(electronApp).catch(() => undefined);
  // A red regression run intentionally wedges main's archive queue.
  // Exit only this isolated harness process so cleanup cannot hang.
  const blocked = await electronApp
    .evaluate(
      () =>
        globalThis.__archiveActivityObservation?.entered &&
        !globalThis.__archiveActivityObservation?.completed,
    )
    .catch(() => false);
  await restoreArchiveActivityOverrides(electronApp).catch(() => undefined);
  if (blocked) {
    await captureDaemonDryRunEvidence(electronApp);
    await electronApp.evaluate(({ app }) => app.exit(0)).catch(() => undefined);
  }
  await closeCanopy(electronApp, userDataDir);
}
