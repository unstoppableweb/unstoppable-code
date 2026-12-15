import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/device_link/chats/recent_chat.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/ui/core/chat/widgets/chat_overview_row.dart';
import 'package:mobile/device_link/projects/clones.dart';
import 'package:mobile/device_link/worktrees/models.dart';
import 'package:mobile/ui/core/action_dialogs.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/add_project_sheet.dart';
import 'package:mobile/ui/core/workspaces/project_clone_row.dart';
import 'package:mobile/ui/core/workspaces/workspace_section_header.dart';
import 'controller.dart';
import 'package:provider/provider.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/ui/core/widgets/chat_list_notice.dart';
import 'rust/same_name.dart';
import '../space_notifications/space_notifications_sheet.dart';
import '../space_notifications/space_notifications_view_model.dart';
import 'worktree_archive_row.dart';

class DeviceProjectsOverview extends StatefulWidget {
  const DeviceProjectsOverview({
    super.key,
    required this.controller,
    required this.onOpenWorktree,
    this.opening = false,
    this.openError,
    required this.onOpenChat,
    this.onCreateTask,
    this.header,
  });
  final ComputerConnectController controller;

  /// Leads the list, above Projects: Home's Recent.
  final Widget? header;
  final ValueChanged<DeviceProject>? onCreateTask;
  final bool opening;
  final String? openError;
  final ValueChanged<DeviceWorktree> onOpenWorktree;
  final ValueChanged<DeviceChatRef> onOpenChat;
  @override
  State<DeviceProjectsOverview> createState() => _DeviceProjectsOverviewState();
}

class _DeviceProjectsOverviewState extends State<DeviceProjectsOverview> {
  final _expanded = <String>{};
  bool _emptyProjectsExpanded = false;
  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final workspaceContext = context.watch<WorkspaceContext?>();
    final scope = controller.overviewScopeFor(workspaceContext);
    // A clone is added as Personal, so adding one and its pending rows stay
    // out of organization contexts.
    final addsProjects = workspaceContext?.isPersonal ?? true;
    final clones = addsProjects && controller.active
        ? controller.clones.clones
        : const <CloneRowView>[];
    final worktrees = scope.worktrees;
    final projects = scope.projects;
    final colors = AppColors.of(context);
    final allChats = scope.chats(controller.overview.catalog);
    final coworkProjectIds = {
      for (final project in projects)
        if (project.type == 'cowork') project.id,
    };
    final standalone = allChats
        .where((chat) => coworkProjectIds.contains(chat.projectId))
        .toList();
    final chatTitles = latestWorktreeChatTitles(
      controller.overview.recents(
        workspaceContext ?? const WorkspaceContext.personal(),
      ),
    );
    final rows = <Widget>[
      ?widget.header,
      if (controller.error case final error?) Text(error),
      if (widget.openError case final error?) Text(error),
      if (scope.hasUnknownOwners)
        // Missing ownership is not an empty computer or a Personal project.
        ChatListNotice(
          message: deviceOwnershipHiddenMessage,
          onRetry: controller.refresh,
        ),
      // Worktrees belong under their projects, without a duplicate attention queue.
      Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: Row(
          children: [
            Text(
              'Projects',
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                color: colors.foregroundSecondary,
                fontWeight: AppTypography.emphasisWeight,
                fontVariations: AppTypography.emphasisVariations,
              ),
            ),
            const SizedBox(width: 8),
            if (projects.isNotEmpty)
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 1),
                decoration: BoxDecoration(
                  color: Theme.of(context).colorScheme.surfaceContainerHighest,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Text(
                  '${projects.length}',
                  style: Theme.of(context).textTheme.labelSmall,
                ),
              ),
            const Spacer(),
            if (addsProjects)
              CanopyIconButton(
                key: const ValueKey('add-project-header'),
                glyph: CanopyGlyph.plusMedium,
                tooltip: 'Add project',
                size: CanopyIconButtonSize.small,
                onPressed: controller.chats.online
                    ? () => unawaited(_addProject())
                    : null,
              ),
          ],
        ),
      ),
      for (final clone in clones)
        ProjectCloneRow(
          key: ValueKey('device-project-clone-${clone.jobId}'),
          name: clone.name,
          status: sameName(ProjectCloneStatus.values, clone.phase),
          failure: clone.failure,
          onDismiss: clone.dismissible
              ? () => controller.clones.dismiss(clone.jobId)
              : null,
        ),
    ];
    Widget header(DeviceProject project, String itemLabel) =>
        WorkspaceSectionHeader(
          key: ValueKey('device-project-${project.id}'),
          id: project.id,
          name: project.name,
          itemLabel: itemLabel,
          icon: workspaceTypeGlyph(project.type),
          accent: project.temporary
              ? colors.foregroundSecondary
              : workspaceColor(project.color) ??
                    Theme.of(context).colorScheme.primary,
          collapsed: !_expanded.contains(project.id),
          onCreateTask: widget.onCreateTask == null
              ? null
              : () => widget.onCreateTask!(project),
          createTaskEnabled:
              !widget.opening &&
              controller.chats.online &&
              !controller.scopePending,
          onToggle: () => setState(() {
            if (!_expanded.remove(project.id)) _expanded.add(project.id);
          }),
        );
    // Projects shown with nothing in them fold into one row after the rest.
    final emptyProjects = <DeviceProject>[];
    for (final project in projects) {
      final branches = worktrees
          .where((w) => w.projectId == project.id)
          .toList();
      final chats = standalone.where((c) => c.projectId == project.id).toList();
      final empty = project.type == 'cowork' ? chats.isEmpty : branches.isEmpty;
      if (empty) {
        if (project.alwaysShow) emptyProjects.add(project);
        continue;
      }
      rows.add(
        header(
          project,
          project.type == 'cowork'
              ? '${chats.length} ${chats.length == 1 ? 'chat' : 'chats'}'
              : '${branches.length} ${branches.length == 1 ? 'worktree' : 'worktrees'}',
        ),
      );
      if (!_expanded.contains(project.id)) continue;
      for (final worktree in branches) {
        rows.add(_worktree(worktree, chatTitles[worktree.key]));
      }
      for (final chat in chats) {
        rows.add(_chat(chat));
      }
      rows.add(const SizedBox(height: 4));
    }
    if (emptyProjects.isNotEmpty) {
      rows.add(
        _EmptyProjectsRow(
          key: const ValueKey('device-empty-projects'),
          count: emptyProjects.length,
          expanded: _emptyProjectsExpanded,
          onToggle: () =>
              setState(() => _emptyProjectsExpanded = !_emptyProjectsExpanded),
        ),
      );
      if (_emptyProjectsExpanded) {
        for (final project in emptyProjects) {
          rows.add(
            header(
              project,
              project.type == 'cowork' ? 'No chats' : 'No worktrees',
            ),
          );
        }
      }
    }
    final pending =
        !controller.chats.online ||
        controller.loading ||
        controller.scopePending;
    // An error or unknown owners explain an empty list themselves.
    final explained = controller.error != null || scope.hasUnknownOwners;
    // Home's loading bar shows initial loads and invalidated ownership; the
    // list is never known empty until they finish, and holds the shape of
    // projects meanwhile.
    final unread = pending && !controller.overview.hasInventory;
    if (!explained && clones.isEmpty) {
      if (!unread) {
        if (worktrees.isEmpty && standalone.isEmpty) {
          rows.add(
            const Padding(
              padding: EdgeInsets.all(24),
              child: Text('No worktrees are available in this context.'),
            ),
          );
        }
      } else if (projects.isEmpty &&
          (controller.loading || controller.scopePending)) {
        for (final (index, sample) in _sampleProjects.indexed) {
          rows.add(
            _ProjectSkeleton(key: ValueKey('project-skeleton-$index'), sample),
          );
        }
      }
    }
    final indexByKey = {
      for (var index = 0; index < rows.length; index++) ?rows[index].key: index,
    };
    return RefreshIndicator(
      onRefresh: controller.refresh,
      child: ListView.builder(
        key: const ValueKey('device-projects-list'),
        physics: const AlwaysScrollableScrollPhysics(),
        // Home pins its composer below; room for Recent goes above Projects.
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
        itemCount: rows.length,
        findChildIndexCallback: (key) => indexByKey[key],
        itemBuilder: (_, index) => rows[index],
      ),
    );
  }

  Future<void> _addProject() async {
    final controller = widget.controller;
    // An unknown result blocks another clone, even when its row is hidden,
    // until the user checks Projects on the computer and accepts a possible
    // duplicate. Dismiss only hides the row.
    if (controller.clones.unconfirmed case final unknown?) {
      final confirmed = await confirmDestructive(
        context,
        title: 'Add another project?',
        message:
            "Your computer didn't confirm whether it added “${unknown.name}”. "
            'Check Projects on your computer first. Adding it again could '
            'create a duplicate.',
        confirmLabel: 'Add project',
        confirmKey: const ValueKey('add-project-unknown-confirm'),
      );
      if (!confirmed ||
          !_canAdd(controller) ||
          !await controller.clones.acknowledgeUnknown(unknown.jobId)) {
        return;
      }
    }
    if (!mounted || !_canAdd(controller)) return;
    await showAddProjectSheet(
      context,
      description:
          'Your computer clones the repository and adds it to Personal.',
      // The context or selected computer can change while the computer looks
      // up its clone folder.
      onSubmit: (url) =>
          controller.clones.add(url, stillAllowed: () => _canAdd(controller)),
    );
  }

  bool _canAdd(ComputerConnectController controller) =>
      mounted &&
      identical(widget.controller, controller) &&
      controller.active &&
      (context.read<WorkspaceContext?>()?.isPersonal ?? true);

  /// A Cowork chat row. A long press (or the "Notifications" accessibility
  /// action) opens its Work Entry's notification choices once the computer
  /// has registered the entry's notification space.
  Widget _chat(DeviceChatRef chat) {
    final key = ValueKey('device-overview-chat-${chat.id}');
    final notifications = context.read<SpaceNotificationsViewModel?>();
    final spaceId = widget.controller.overview.workEntryNotificationSpaceId(
      chat.id,
    );
    final openNotifications = notifications == null || spaceId == null
        ? null
        : () => unawaited(
            showSpaceNotificationsSheet(
              context,
              viewModel: notifications,
              spaceId: spaceId,
              title: chat.title,
            ),
          );
    final tile = ChatOverviewRow(
      key: openNotifications == null ? key : null,
      title: chat.title,
      unread: widget.controller.overview.chatUnread(chat),
      working: widget.controller.overview.chatWorking(chat),
      onTap: () => widget.onOpenChat(chat),
      onLongPress: openNotifications,
    );
    if (openNotifications == null) return tile;
    return Semantics(
      key: key,
      customSemanticsActions: {
        const CustomSemanticsAction(label: 'Notifications'): openNotifications,
      },
      child: tile,
    );
  }

  Widget _worktree(DeviceWorktree worktree, String? chatTitle) =>
      DeviceWorktreeArchiveRow(
        key: ValueKey('device-worktree-${worktree.key}'),
        controller: widget.controller,
        worktree: worktree,
        chatTitle: chatTitle,
        onTap: () => widget.onOpenWorktree(worktree),
      );
}

/// Sample projects for the loading state: a name and its item count.
const _sampleProjects = [
  ('canopy', '4 worktrees'),
  ('Planning', '2 chats'),
  ('website', '1 worktree'),
];

/// A loading project: a real header with sample data, measured into a
/// skeleton.
class _ProjectSkeleton extends StatelessWidget {
  const _ProjectSkeleton(this.sample, {super.key});

  final (String, String) sample;

  @override
  Widget build(BuildContext context) => CanopySkeleton(
    child: WorkspaceSectionHeader(
      id: 'sample',
      name: sample.$1,
      itemLabel: sample.$2,
      icon: CanopyGlyph.folder1,
      accent: AppColors.of(context).foregroundSecondary,
      collapsed: true,
      onToggle: () {},
      // Holds the room Home's new-task button takes.
      onCreateTask: () {},
    ),
  );
}

/// One row standing for every shown project with nothing in it; a tap
/// lists them, each with its own new chat button.
class _EmptyProjectsRow extends StatelessWidget {
  const _EmptyProjectsRow({
    super.key,
    required this.count,
    required this.expanded,
    required this.onToggle,
  });
  final int count;
  final bool expanded;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final label =
        '$count ${count == 1 ? 'project' : 'projects'} without worktrees';
    return Semantics(
      button: true,
      expanded: expanded,
      child: InkWell(
        borderRadius: BorderRadius.circular(AppRadii.md),
        onTap: onToggle,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 44),
          child: Row(
            children: [
              CanopyIcon(
                glyph: expanded
                    ? CanopyGlyph.chevronDownSmall
                    : CanopyGlyph.chevronRightSmall,
                size: 20,
                tint: colors.foregroundSecondary,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    color: colors.foregroundSecondary,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
