import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/worktrees/overview_scope.dart';
import 'package:mobile/ui/core/chat/widgets/chat_search_view.dart';

import '../chats_screen.dart';

import 'package:mobile/ui/core/navigation/home_recent_chats.dart';

import 'computer_chat_row.dart';
import 'home_openers.dart';
import 'controller.dart';
import 'recent_chats.dart';

import 'package:provider/provider.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/ui/core/workspace_context_label.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';

/// Every chat on the selected computer: its Recents first, in Home's order
/// and with Orchestrator chats, then the rest of the search catalog, with a
/// search across titles, projects and branches.
class DeviceChatSearchScreen extends StatefulWidget {
  const DeviceChatSearchScreen({
    super.key,
    required this.controller,
    required this.recentChats,
    required this.computerId,
    this.autofocus = true,
  });
  final ComputerConnectController controller;
  final ComputerRecentChats recentChats;
  final String computerId;

  /// Opens the keyboard on the search field; See all lists first.
  final bool autofocus;
  @override
  State<DeviceChatSearchScreen> createState() => _DeviceChatSearchScreenState();
}

class _DeviceChatSearchScreenState extends State<DeviceChatSearchScreen> {
  int? _openingGeneration;
  String? _openError;
  late Listenable _changes;
  bool _updatePending = false;

  void _changed() {
    if (_updatePending) return;
    _updatePending = true;
    // Account teardown can notify while the home route is being disposed.
    // A pushed search route outlives it; rebuild after that locked frame.
    scheduleMicrotask(() {
      _updatePending = false;
      if (mounted) setState(() {});
    });
  }

  void _listen() {
    _changes = Listenable.merge([widget.controller, widget.controller.chats])
      ..addListener(_changed);
  }

  @override
  void didUpdateWidget(DeviceChatSearchScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      _changes.removeListener(_changed);
      _listen();
    }
  }

  WorkspaceContext? _context;
  int _contextGeneration = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final selected = context.watch<WorkspaceContext?>();
    if (selected != _context) {
      _context = selected;
      _openError = null;
      _contextGeneration++;
    }
  }

  @override
  void dispose() {
    _changes.removeListener(_changed);
    if (_openingGeneration case final generation?) {
      unawaited(widget.controller.restoreOverview(generation));
    }
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    _listen();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(widget.controller.refresh());
    });
  }

  @override
  Widget build(BuildContext context) {
    final model = widget.controller.chats;
    final selected = context.watch<WorkspaceContext?>();
    final scope = widget.controller.scopeFor(selected);
    final recent = _recentItems(
      selected ?? const WorkspaceContext.personal(),
      scope,
    );
    final recentKeys = {for (final item in recent) item.id};
    return ChatSearchView(
      key: ValueKey((widget.controller, selected)),
      autofocus: widget.autofocus,
      contextLabel:
          context.watch<WorkspaceContextLabel?>()?.value ??
          WorkspaceContextLabel.fallback(selected),
      loading:
          widget.controller.active &&
          (model.catalogLoading ||
              widget.controller.loading ||
              widget.controller.scopePending),
      error:
          widget.controller.error ??
          _openError ??
          model.error ??
          (scope.hasUnknownOwners ? deviceOwnershipHiddenMessage : null),
      onRetry: _retry,
      items: [
        ...recent,
        for (final item in deviceChatSearchItems(
          widget.controller,
          scope,
          onOpen: _openCatalogChat,
        ))
          if (!recentKeys.contains(item.id)) item,
      ],
    );
  }

  /// The computer's Recents in Home's order, keyed like catalog rows so
  /// the catalog doesn't list them twice.
  List<ChatSearchItem> _recentItems(
    WorkspaceContext workspaceContext,
    DeviceOverviewScope scope,
  ) {
    final byKey = {
      for (final chat in widget.controller.overview.recents(workspaceContext))
        ComputerChatRows.keyFor(widget.computerId, chat.ref): chat,
    };
    return [
      for (final row
          in widget.recentChats
              .readComputer(widget.computerId, workspaceContext)
              .chats)
        if (byKey[row.key] case final chat?)
          ChatSearchItem(
            id: deviceChatSearchId(chat.ref),
            title: row.title,
            subtitle: row.subtitle ?? '',
            kind: row.kind ?? RecentChatKind.cowork,
            avatar: row.avatar,
            terms: [
              ?_branch(widget.controller, scope, chat.ref),
              // Its subtitle is the Orchestrator's custom name, and
              // "Orchestrator" still finds it (CAN-10102).
              if (row.kind == RecentChatKind.orchestrator) orchestratorLabel,
            ],
            onOpen: () => unawaited(
              row.open(context, recentPageHost(Navigator.of(context))),
            ),
          ),
    ];
  }

  VoidCallback _openCatalogChat(DeviceChatRef ref, String? worktreeName) {
    final model = widget.controller.chats;
    return !model.online
        ? () {}
        : () async {
            if (!widget.controller
                .scopeFor(context.read<WorkspaceContext?>())
                .includesChat(ref)) {
              _explainPendingScope();
              return;
            }
            setState(() => _openError = null);
            final contextGeneration = _contextGeneration;
            final pending = model.open(ref);
            final generation = model.chats.selectionGeneration;
            _openingGeneration = generation;
            final opened = await pending;
            if (!mounted ||
                _openingGeneration != generation ||
                model.chats.selectionGeneration != generation) {
              return;
            }
            _openingGeneration = null;
            if (!opened ||
                contextGeneration != _contextGeneration ||
                !widget.controller
                    .scopeFor(context.read<WorkspaceContext?>())
                    .includesChat(ref)) {
              _explainPendingScope();
              await widget.controller.restoreOverview(generation);
              return;
            }
            widget.controller.enterChat();
            await Navigator.of(context).push<void>(
              MaterialPageRoute(
                builder: (_) => DeviceChatScreen(
                  model: model,
                  worktree: widget.controller.activityContext(ref),
                  locationLabel: worktreeName,
                ),
              ),
            );
            if (mounted) {
              await widget.controller.restoreOverview(
                model.chats.selectionGeneration,
              );
            }
          };
  }

  void _explainPendingScope() {
    if (mounted && widget.controller.active && widget.controller.scopePending) {
      setState(() => _openError = deviceScopeRefreshingMessage);
    }
  }

  void _retry() {
    setState(() => _openError = null);
    unawaited(widget.controller.retrySearch());
  }
}

/// A search row's id for [ref], the same for its Recents and catalog rows.
String deviceChatSearchId(DeviceChatRef ref) => ref.key;

String? _branch(
  ComputerConnectController controller,
  DeviceOverviewScope scope,
  DeviceChatRef ref,
) => scope.worktrees
    .where((w) => w.key == '${ref.projectId}/${ref.worktreeId}')
    .map((w) => controller.overview.row(w).branch)
    .firstOrNull;

/// [scope]'s chats in [controller]'s search catalog as search rows, each
/// with its worktree's name when it has one. [onOpen] gives a row's tap.
List<ChatSearchItem> deviceChatSearchItems(
  ComputerConnectController controller,
  DeviceOverviewScope scope, {
  required VoidCallback Function(DeviceChatRef ref, String? worktreeName)
  onOpen,
}) => [
  for (final ref in scope.chats(controller.overview.catalog))
    if (scope.worktrees
            .where((w) => w.key == '${ref.projectId}/${ref.worktreeId}')
            .firstOrNull
        case final worktree)
      ChatSearchItem(
        id: deviceChatSearchId(ref),
        title: ref.title,
        subtitle: worktree != null
            ? '${worktree.projectName} · ${worktree.name}'
            : controller.overview.catalogWorkspaces
                      .where((w) => w.id == ref.projectId)
                      .map((w) => w.name)
                      .firstOrNull ??
                  '',
        kind: worktree != null
            ? RecentChatKind.worktree
            : RecentChatKind.cowork,
        terms: [?_branch(controller, scope, ref)],
        onOpen: onOpen(ref, worktree?.name),
      ),
];
