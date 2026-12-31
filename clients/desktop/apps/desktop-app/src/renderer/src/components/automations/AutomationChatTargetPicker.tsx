import { useCallback, useEffect, useState, type JSX } from 'react';
import {
  getExecutionHarnessForModel,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { CHAT_UNIT_LABEL, WORKTREE_UNIT_LABEL } from '@canopy/protocol';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { useProjectsStore } from '@/stores/projectsStore';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { getWorktreeBranchDisplayName } from '@/lib/worktreeDisplayName';
import { getChatTabLabel } from '@/lib/chatTabLabel';
import {
  Stack,
  Button,
  DelayedLoadingPlaceholder,
  FormField,
  Skeleton,
} from '@canopy/ui-shared/components';
import { SearchableSelect } from '../shared/SearchableSelect';
import {
  openAutomationRunDestination,
  type AutomationRunDestination,
} from './resolveAutomationRunDestination';
import type { WorktreeSessionTarget } from './worktreeSessionPrompt';
import { ErrorBanner } from '@canopy/ui-shared/components';

const CONTAINER_KEY = 'container:';
const CONTAINER_KEY_UNLISTED = 'container:selected';

export const AUTOMATION_CHAT_TARGET_UNAVAILABLE_ERROR =
  'That chat is no longer available. Pick another destination.';

export const AUTOMATION_CHAT_TARGET_INCOMPLETE_ERROR =
  'Pick a destination for this workflow.';

export const AUTOMATION_NEW_CHAT_TARGET_LABEL = `New ${CHAT_UNIT_LABEL.toLowerCase()}`;

export type AutomationChatTargetStatus = 'ready' | 'incomplete' | 'unavailable';

interface ContainerOption {
  id: string;
  label: string;
}

interface ChatOption {
  id: string;
  label: string;
}

export interface AutomationChatTargetPickerProps {
  workspaceId: string;
  value: WorktreeSessionTarget | undefined;
  ownerDocument?: Document;
  onChange: (next: WorktreeSessionTarget | undefined) => void;
  onStatusChange?: (status: AutomationChatTargetStatus) => void;
  showChat?: boolean;
  offerNewChat?: boolean;
  positionalIds?: boolean;
  showSummary?: boolean;
}

async function loadChatOptions(
  workspaceId: string,
  containerId: string,
): Promise<ChatOption[]> {
  const loaded = await window.api.chat.loadTabs({
    projectId: workspaceId,
    worktreeId: containerId,
  });
  return loaded.tabs
    .filter(
      (tab: PersistedChatTab) =>
        (tab.kind ?? 'chat') === 'chat' &&
        tab.readOnly !== true &&
        tab.providerType !== 'cursor' &&
        tab.executionHarness !== 'cursor' &&
        (!tab.model || getExecutionHarnessForModel(tab.model) !== 'cursor'),
    )
    .map((tab: PersistedChatTab) => ({
      id: tab.id,
      label: getChatTabLabel(tab),
    }));
}

export function AutomationChatTargetPicker({
  workspaceId,
  value,
  ownerDocument,
  onChange,
  onStatusChange,
  showChat = true,
  offerNewChat = true,
  positionalIds = false,
  showSummary = true,
}: AutomationChatTargetPickerProps): JSX.Element {
  const projects = useProjectsStore((state) => state.projects);
  const isAppAdvisor = workspaceId === APP_ADVISOR_PROJECT_ID;
  const project = projects.find((candidate) => candidate.id === workspaceId);
  const isCowork = project?.type === 'cowork';
  const workspaceName = project ? getWorkspaceDisplayName(project) : undefined;
  const containerLabel =
    isCowork || isAppAdvisor ? 'Work Entry' : WORKTREE_UNIT_LABEL;
  const workEntryProjectId = isAppAdvisor
    ? APP_ADVISOR_PROJECT_ID
    : project?.type === 'cowork'
      ? project.id
      : undefined;

  const [containers, setContainers] = useState<ContainerOption[] | null>(null);
  const [chats, setChats] = useState<ChatOption[] | null>(null);
  const [chatsError, setChatsError] = useState(false);
  const [openChatError, setOpenChatError] = useState<string | null>(null);

  const selectedContainerId =
    value && value.workspaceId === workspaceId ? value.worktreeId : '';
  const selectedChatId =
    value && value.workspaceId === workspaceId ? value.chatId : '';

  useEffect(() => {
    if (workEntryProjectId === undefined) {
      if (!project || project.type === 'cowork') {
        setContainers(null);
        return undefined;
      }
      setContainers(
        project.worktrees.map((worktree) => ({
          id: worktree.uuid,
          label: getWorktreeBranchDisplayName({
            rawBranch: worktree.branchName,
            worktreeName: worktreeNameOf(worktree),
            hasMultipleBranches: false,
            getBranchDisplayName: (branchName) => branchName,
          }),
        })),
      );
      return undefined;
    }
    let cancelled = false;
    setContainers(null);
    void (async (): Promise<void> => {
      try {
        const listed = await window.api.workEntries.list({
          projectId: workEntryProjectId,
        });
        if (cancelled) return;
        setContainers(
          listed.entries.map((entry) => ({
            id: entry.id,
            label: entry.title || entry.id,
          })),
        );
      } catch {
        if (!cancelled) setContainers([]);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [project, workEntryProjectId]);

  useEffect(() => {
    if (!workspaceId || !selectedContainerId) {
      setChats(null);
      setChatsError(false);
      return undefined;
    }
    let cancelled = false;
    setChats(null);
    setChatsError(false);
    void (async (): Promise<void> => {
      try {
        const options = await loadChatOptions(workspaceId, selectedContainerId);
        if (cancelled) return;
        setChats(options);
      } catch {
        if (cancelled) return;
        setChats([]);
        setChatsError(true);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [selectedContainerId, workspaceId]);

  const containerMissing =
    containers !== null &&
    selectedContainerId !== '' &&
    !containers.some((option) => option.id === selectedContainerId);
  const chatMissing =
    selectedChatId !== '' &&
    (chatsError ||
      (chats !== null &&
        !chats.some((option) => option.id === selectedChatId)));
  const unavailable = containerMissing || chatMissing;
  const isNewChat = selectedChatId === '';
  const complete = selectedContainerId !== '';
  const probePending =
    complete &&
    (containers === null ||
      (!isNewChat && !containerMissing && chats === null));

  const status: AutomationChatTargetStatus = unavailable
    ? 'unavailable'
    : complete && !probePending
      ? 'ready'
      : 'incomplete';

  useEffect(() => {
    onStatusChange?.(status);
  }, [onStatusChange, selectedChatId, selectedContainerId, status]);

  const containerKey = (id: string): string => {
    if (!positionalIds || id === '') return id;
    const index = (containers ?? []).findIndex((option) => option.id === id);
    return index < 0
      ? CONTAINER_KEY_UNLISTED
      : `${CONTAINER_KEY}${String(index)}`;
  };
  const handleContainerChange = useCallback(
    (key: string): void => {
      const nextId = !positionalIds
        ? key
        : key === CONTAINER_KEY_UNLISTED
          ? selectedContainerId
          : key.startsWith(CONTAINER_KEY)
            ? (containers?.[Number(key.slice(CONTAINER_KEY.length))]?.id ?? '')
            : key;
      if (!nextId) {
        onChange(undefined);
        return;
      }
      const label = containers?.find((option) => option.id === nextId)?.label;
      onChange({
        workspaceId,
        worktreeId: nextId,
        chatId: '',
        ...(workspaceName ? { workspaceName } : {}),
        ...(label ? { worktreeName: label } : {}),
      });
    },
    [
      containers,
      onChange,
      positionalIds,
      selectedContainerId,
      workspaceId,
      workspaceName,
    ],
  );

  const handleChatChange = useCallback(
    (nextId: string): void => {
      if (!selectedContainerId) return;
      const containerName = containers?.find(
        (option) => option.id === selectedContainerId,
      )?.label;
      const chatTitle = nextId
        ? chats?.find((option) => option.id === nextId)?.label
        : undefined;
      onChange({
        workspaceId,
        worktreeId: selectedContainerId,
        chatId: nextId,
        ...(workspaceName ? { workspaceName } : {}),
        ...(containerName ? { worktreeName: containerName } : {}),
        ...(chatTitle ? { chatTitle } : {}),
      });
    },
    [
      chats,
      containers,
      onChange,
      selectedContainerId,
      workspaceId,
      workspaceName,
    ],
  );

  return (
    <Stack gap="inline" data-testid="automations-form-chat-target">
      <FormField label={containerLabel}>
        {(control) => {
          const select = (
            <SearchableSelect
              id={control.id}
              value={containerKey(selectedContainerId)}
              ownerDocument={ownerDocument}
              options={(containers ?? []).map((option) => ({
                id: containerKey(option.id),
                label: option.label,
                maskInReplay: true,
              }))}
              selectedFallback={
                selectedContainerId
                  ? {
                      id: containerKey(selectedContainerId),
                      label: value?.worktreeName || selectedContainerId,
                      maskInReplay: true,
                    }
                  : undefined
              }
              onChange={handleContainerChange}
              placeholder={
                containers?.length === 0
                  ? `No ${containerLabel.toLowerCase()}s available`
                  : `Select a ${containerLabel.toLowerCase()}`
              }
              searchPlaceholder={`Search ${containerLabel.toLowerCase()}s`}
              emptyListMessage="No matches"
              disabled={!project && !isAppAdvisor}
              testId="automations-form-chat-target-worktree"
            />
          );
          return containers === null && !selectedContainerId ? (
            <DelayedLoadingPlaceholder>
              <Skeleton
                loading
                label={`Loading ${containerLabel.toLowerCase()}s`}
                testId="automations-form-chat-target-worktree-loading"
              >
                {select}
              </Skeleton>
            </DelayedLoadingPlaceholder>
          ) : (
            select
          );
        }}
      </FormField>
      {showChat ? (
        <FormField label={CHAT_UNIT_LABEL}>
          {(control) => (
            <SearchableSelect
              id={control.id}
              value={selectedChatId}
              ownerDocument={ownerDocument}
              options={(chats ?? []).map((option) => ({
                id: option.id,
                label: option.label,
                maskInReplay: true,
              }))}
              selectedFallback={
                selectedChatId
                  ? {
                      id: selectedChatId,
                      label: value?.chatTitle || selectedChatId,
                      maskInReplay: true,
                    }
                  : undefined
              }
              onChange={handleChatChange}
              emptyOption={
                selectedContainerId && offerNewChat
                  ? {
                      id: '',
                      label: AUTOMATION_NEW_CHAT_TARGET_LABEL,
                      subtitle: `Start a new ${CHAT_UNIT_LABEL.toLowerCase()} each run`,
                    }
                  : undefined
              }
              placeholder={
                !selectedContainerId
                  ? `Select a ${containerLabel.toLowerCase()} first`
                  : offerNewChat
                    ? AUTOMATION_NEW_CHAT_TARGET_LABEL
                    : `Select a ${CHAT_UNIT_LABEL.toLowerCase()}`
              }
              searchPlaceholder={`Search ${CHAT_UNIT_LABEL.toLowerCase()}s`}
              emptyListMessage="No matches"
              disabled={!selectedContainerId}
              testId="automations-form-chat-target-chat"
            />
          )}
        </FormField>
      ) : null}
      {complete && !isNewChat && !unavailable ? (
        <div className="flex flex-col text-xs gap-1">
          <Button
            className="self-start"
            variant="link"
            onClick={(): void => {
              setOpenChatError(null);
              const destination: AutomationRunDestination = isAppAdvisor
                ? { kind: 'app-advisor-chat', chatId: selectedChatId }
                : isCowork
                  ? {
                      kind: 'cowork-chat',
                      workspaceId,
                      chatId: selectedChatId,
                    }
                  : {
                      kind: 'worktree-chat',
                      projectId: workspaceId,
                      worktreeId: selectedContainerId,
                      chatId: selectedChatId,
                    };
              void openAutomationRunDestination(destination).then((result) => {
                if (!result.ok) setOpenChatError(result.error);
              });
            }}
            data-testid="automations-form-open-chat"
          >
            Open {CHAT_UNIT_LABEL.toLowerCase()}
          </Button>
          <ErrorBanner
            errorSource="automation-chat-target-picker-open"
            className=""
            error={openChatError}
          />
        </div>
      ) : null}
      {unavailable ? (
        <ErrorBanner
          errorSource="automations-form-chat-target-unavailable"
          displayErrorCode="external.state_changed"
          className=""
          error={AUTOMATION_CHAT_TARGET_UNAVAILABLE_ERROR}
          testId="automations-form-chat-target-unavailable"
        />
      ) : !showSummary ? null : complete && isNewChat ? (
        <p className="text-2xs fg-secondary">
          Each run starts a new {CHAT_UNIT_LABEL.toLowerCase()} in this{' '}
          {containerLabel.toLowerCase()}.
        </p>
      ) : (
        <p className="text-2xs fg-secondary">
          Runs use the chosen {CHAT_UNIT_LABEL.toLowerCase()}&apos;s own model
          and plugins.
        </p>
      )}
    </Stack>
  );
}
