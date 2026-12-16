import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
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
import 'package:mobile/ui/core/motion.dart';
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
import 'home_dock.dart';
import 'home_entrance.dart';
import 'home_project_card.dart';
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
  final _entrance = HomeEntranceGate();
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
        padding: const EdgeInsets.only(bottom: 8),
        child: Row(
          children: [
            Semantics(
              header: true,
              child: Text(
                'Projects',
                style: AppTypography.sectionHeading.copyWith(
                  color: colors.foreground,
                ),
              ),
            ),
            const SizedBox(width: 8),
            if (projects.isNotEmpty)
              DecoratedBox(
                decoration: ShapeDecoration(
                  color: colors['bg-muted'],
                  shape: const StadiumBorder(),
                ),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 1,
                  ),
                  child: Text(
                    '${projects.length}',
                    style: Theme.of(context).textTheme.labelSmall?.copyWith(
                      color: colors.foregroundSecondary,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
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
    Color? accent(DeviceProject project) => project.temporary
        ? null
        : workspaceColor(project.color) ??
              Theme.of(context).colorScheme.primary;
    Widget header(DeviceProject project, String itemLabel) =>
        WorkspaceSectionHeader(
          key: ValueKey('device-project-${project.id}'),
          id: project.id,
          name: project.name,
          itemLabel: itemLabel,
          icon: workspaceTypeGlyph(project.type),
          accent: accent(project),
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
    var entering = 0;
    Widget card(
      DeviceProject project,
      String itemLabel, {
      List<Widget>? rows,
    }) => Padding(
      key: ValueKey('device-project-card-${project.id}'),
      padding: const EdgeInsets.only(bottom: 12),
      child: HomeEntrance(
        gate: _entrance,
        index: entering++,
        child: HomeProjectCard(
          header: header(project, itemLabel),
          accent: accent(project),
          rows: rows,
        ),
      ),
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
        card(
          project,
          project.type == 'cowork'
              ? '${chats.length} ${chats.length == 1 ? 'chat' : 'chats'}'
              : '${branches.length} ${branches.length == 1 ? 'worktree' : 'worktrees'}',
          rows: _expanded.contains(project.id)
              ? [
                  for (final worktree in branches)
                    _worktree(worktree, chatTitles[worktree.key]),
                  for (final chat in chats) _chat(chat),
                ]
              : null,
        ),
      );
    }
    if (emptyProjects.isNotEmpty) {
      rows.add(
        Padding(
          key: const ValueKey('device-empty-projects'),
          padding: const EdgeInsets.only(bottom: 12),
          child: HomeEntrance(
            gate: _entrance,
            index: entering++,
            child: _EmptyProjectsRow(
              count: emptyProjects.length,
              expanded: _emptyProjectsExpanded,
              onToggle: () => setState(
                () => _emptyProjectsExpanded = !_emptyProjectsExpanded,
              ),
            ),
          ),
        ),
      );
      if (_emptyProjectsExpanded) {
        for (final project in emptyProjects) {
          rows.add(
            card(
              project,
              project.type == 'cowork' ? 'No chats' : 'No worktrees',
            ),
          );
        }
      }
    }
    if (projects.isNotEmpty) _entrance.closeAfterFrame();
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
        // Home's composer floats over the bottom: the last project stays
        // reachable above it.
        padding: EdgeInsets.fromLTRB(
          16,
          12,
          16,
          16 + HomeDockInset.of(context),
        ),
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

/// A loading project: a real card with sample data, measured into a
/// skeleton.
class _ProjectSkeleton extends StatelessWidget {
  const _ProjectSkeleton(this.sample, {super.key});

  final (String, String) sample;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: CanopySkeleton(
      child: CanopySkeletonSurface(
        color: AppColors.of(context).surfaceRaised,
        radius: AppRadii.xxl,
        child: HomeProjectCard(
          accent: null,
          header: WorkspaceSectionHeader(
            id: 'sample',
            name: sample.$1,
            itemLabel: sample.$2,
            icon: CanopyGlyph.folder1,
            accent: null,
            collapsed: true,
            onToggle: () {},
            // Holds the room Home's new-task button takes.
            onCreateTask: () {},
          ),
        ),
      ),
    ),
  );
}

/// One row standing for every shown project with nothing in it; a tap
/// lists them, each with its own new chat button.
class _EmptyProjectsRow extends StatelessWidget {
  const _EmptyProjectsRow({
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
      expanded: expanded,
      child: CanopyCard(
        onTap: onToggle,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 52),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppTypography.bodySmall.copyWith(
                      fontSize: 14,
                      height: 20 / 14,
                      color: colors.foregroundSecondary,
                    ),
                  ),
                ),
                AnimatedRotation(
                  turns: expanded ? 0.25 : 0,
                  duration: AppMotion.reduced(context)
                      ? Duration.zero
                      : AppMotion.standard,
                  curve: AppMotion.ease,
                  child: CanopyIcon(
                    glyph: CanopyGlyph.chevronRightMedium,
                    size: 20,
                    tint: colors.foregroundSecondary,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
