import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView, CustomBotView;
import 'package:flutter/widgets.dart';
import 'package:mobile/core/design-system/overlay-action/canopy_overlay_action.dart';
import 'package:provider/provider.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/chats/recent_chat.dart';
import 'package:mobile/ui/core/chat/widgets/cached_chat_transcript.dart';
import 'package:mobile/ui/core/chat/widgets/chat_provisioning.dart';
import 'package:mobile/ui/core/chat/widgets/saved_chat_transcript.dart';
import 'package:mobile/ui/core/navigation/home_recent_chat_loading.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';
import 'package:mobile/ui/core/workspaces/workspace_section_header.dart'
    show workspaceColor;

import '../chats_screen.dart';
import 'account_model.dart';
import 'controller.dart';
import 'orchestrator/model.dart';

/// Builds the shell's row for one computer chat. Recents and notification
/// taps share it, so a chat opens the same way from either.
final class ComputerChatRows {
  ComputerChatRows(this.account);
  final ComputerAccountModel account;
  bool _opening = false;

  /// A row's [HomeRecentChat.key].
  static String keyFor(String computerId, DeviceChatRef ref) =>
      'computer-$computerId-${ref.key}';

  HomeRecentChat row(
    String computerId,
    String computerName,
    DeviceRecentChat chat,
  ) {
    late final HomeRecentChat row;
    return row = HomeRecentChat(
      key: keyFor(computerId, chat.ref),
      isCurrent: () =>
          account.sessions.selectedId == computerId &&
          (chat.kind == DeviceRecentKind.orchestrator
                      ? account.sessions.orchestrator?.chats
                      : account.sessions.sessions[computerId]?.chats)
                  ?.state
                  ?.ref
                  .key ==
              chat.ref.key,
      title: chat.ref.title,
      computerName: computerName,
      kind: switch (chat.kind) {
        DeviceRecentKind.worktree => RecentChatKind.worktree,
        DeviceRecentKind.cowork => RecentChatKind.cowork,
        DeviceRecentKind.orchestrator => RecentChatKind.orchestrator,
      },
      avatar: chat.kind == DeviceRecentKind.orchestrator
          ? account
                .sessions
                .sessions[computerId]
                ?.chats
                .connection
                .orchestratorGlyph
          : null,
      projectColor: _projectColor(computerId, chat),
      subtitle: _subtitle(computerId, chat),
      locationLabel: switch (chat.kind) {
        DeviceRecentKind.orchestrator => _orchestratorName(computerId),
        _ => chat.worktreeName,
      },
      activityAt: chat.activityAt,
      attention: switch (chat.attention) {
        DeviceRecentAttention.none => RecentChatAttention.none,
        DeviceRecentAttention.unread => RecentChatAttention.unread,
        DeviceRecentAttention.awaitingAnswer =>
          RecentChatAttention.awaitingAnswer,
      },
      open: (context, showChat) => switch (chat.kind) {
        DeviceRecentKind.orchestrator => _openOrchestrator(
          context,
          computerId,
          chat.ref,
          showChat,
        ),
        _ => _open(
          context,
          computerId,
          chat.ref,
          chat.worktreeName,
          showChat,
          saved: HomeRecentChatLoading(chat: row),
        ),
      },
      cachedTranscript: () {
        // The Orchestrator's chats keep no transcript on the phone.
        if (chat.kind == DeviceRecentKind.orchestrator) return null;
        return _cachedTranscript(computerId, chat.ref);
      },
    );
  }

  /// The menu's row for a custom Bot: its Primary chat, opened in the Bot's
  /// Primary scope, as the desktop's Bot page lands there. Null while the
  /// Bot has no Primary, which the phone can't open.
  HomeRecentChat? bot(
    String computerId,
    String computerName,
    CustomBotView bot,
  ) {
    final chatId = bot.primaryChatId;
    if (chatId == null) return null;
    final ref = DeviceChatRef(
      projectId: bot.projectId,
      worktreeId: bot.primaryScopeId,
      id: chatId,
      title: bot.name,
    );
    return HomeRecentChat(
      key: keyFor(computerId, ref),
      isCurrent: () =>
          account.sessions.selectedId == computerId &&
          account.sessions.sessions[computerId]?.chats.state?.ref.key ==
              ref.key,
      title: bot.name,
      computerName: computerName,
      avatar: bot.glyph ?? const BotGlyphView.default_(),
      locationLabel: bot.name,
      activityAt: null,
      attention: RecentChatAttention.none,
      open: (context, showChat) =>
          _openBot(context, computerId, ref, bot.name, showChat),
    );
  }

  /// The Bot strip's row for the Orchestrator: its Primary chat, the one
  /// its page pins above its Tasks.
  HomeRecentChat orchestratorPrimary(String computerId, String computerName) {
    final name = _orchestratorName(computerId);
    return HomeRecentChat(
      key: 'computer-$computerId-orchestrator-primary',
      isCurrent: () {
        final orchestrator = account.sessions.selectedId == computerId
            ? account.sessions.orchestrator
            : null;
        final primary = orchestrator?.primary;
        return primary != null &&
            orchestrator?.chats.state?.ref.id == primary.chatId;
      },
      title: name,
      computerName: computerName,
      kind: RecentChatKind.orchestrator,
      avatar: account
          .sessions
          .sessions[computerId]
          ?.chats
          .connection
          .orchestratorGlyph,
      locationLabel: name,
      activityAt: null,
      attention: RecentChatAttention.none,
      open: (context, showChat) => _showOrchestrator(
        context,
        computerId,
        showChat,
        // Read the list first, as Home's composer does: the catalog read
        // that showing the Orchestrator may start would otherwise race the
        // open, which gives up while the catalog loads.
        (orchestrator) async {
          await orchestrator.refresh();
          return orchestrator.openPrimary();
        },
      ),
    );
  }

  /// Switches to the Bot's computer, then shows its Primary chat. A Bot's
  /// chat belongs to the computer, not to a context, so no context check
  /// applies, and it keeps no saved copy.
  Future<void> _openBot(
    BuildContext context,
    String computerId,
    DeviceChatRef ref,
    String botName,
    Future<void> Function(Widget page) showChat,
  ) async {
    final controller = account.sessions.sessions[computerId];
    if (_opening || controller == null || !controller.chats.online) return;
    _opening = true;
    try {
      final selecting = account.select(computerId);
      if (!identical(account.sessions.selected, controller)) await selecting;
      if (!context.mounted ||
          !identical(account.sessions.selected, controller)) {
        return;
      }
      controller.enterChat();
      await _showLive(
        controller,
        ref,
        showChat,
        () => DeviceChatScreen(model: controller.chats, locationLabel: botName),
      );
    } finally {
      _opening = false;
    }
  }

  /// The computer's name for its Orchestrator, where its chats are listed
  /// (CAN-10102).
  String _orchestratorName(String computerId) => orchestratorDisplayName(
    account.sessions.sessions[computerId]?.chats.connection.orchestratorName,
  );

  /// The color of the chat's project, as its project card draws it; none
  /// for the Orchestrator or a temporary project.
  Color? _projectColor(String computerId, DeviceRecentChat chat) {
    if (chat.kind == DeviceRecentKind.orchestrator) return null;
    final project = account.sessions.sessions[computerId]?.overview.projects
        .where((p) => p.id == chat.ref.projectId)
        .firstOrNull;
    if (project == null || project.temporary) return null;
    return workspaceColor(project.color);
  }

  /// The chat's project, with its worktree's name for a worktree chat, or
  /// the Orchestrator.
  String? _subtitle(String computerId, DeviceRecentChat chat) {
    if (chat.kind == DeviceRecentKind.orchestrator) {
      return _orchestratorName(computerId);
    }
    final overview = account.sessions.sessions[computerId]?.overview;
    final project =
        overview?.projects
            .where((p) => p.id == chat.ref.projectId)
            .map((p) => p.name)
            .firstOrNull ??
        overview?.catalogWorkspaces
            .where((w) => w.id == chat.ref.projectId)
            .map((w) => w.name)
            .firstOrNull;
    return switch ((project, chat.worktreeName)) {
      (final project?, final worktree?) => '$project · $worktree',
      (final project, final worktree) => project ?? worktree,
    };
  }

  Widget? _cachedTranscript(String computerId, DeviceChatRef ref) {
    final owner = account.sessions.sessions[computerId];
    final feed = owner?.chats.feed;
    if (owner == null ||
        feed == null ||
        feed.cachedTranscript(ref.key) == null) {
      return null;
    }
    return ListenableBuilder(
      listenable: account,
      builder: (context, _) {
        final transcript = feed.cachedTranscript(ref.key);
        // A copy saved before this launch shows while the computer connects;
        // one shown since launch only while it is connected.
        final saved = feed.isSavedTranscript(ref.key);
        final workspaceContext =
            context.watch<WorkspaceContext?>() ??
            const WorkspaceContext.personal();
        if (transcript == null ||
            transcript.rows.isEmpty ||
            !identical(account.sessions.sessions[computerId], owner) ||
            !(owner.chats.online || saved) ||
            // The saved copy's scope is the saved roster's, which shows until
            // the live roster replaces it: it stays up while the computer
            // re-reads ownership after connecting.
            (owner.scopePending && !saved) ||
            !owner.overview.scope(workspaceContext).includesChat(ref)) {
          return const ChatTranscriptLoading(label: 'Loading conversation…');
        }
        // The chat screen always reserves its overlay row, so the preview
        // does too and the messages stay put when the chat lands.
        return saved
            ? SavedChatTranscript(rows: transcript.rows)
            : Padding(
                padding: const EdgeInsets.only(
                  bottom: CanopyOverlayAction.stackOffset,
                ),
                child: CachedChatTranscript(rows: transcript.rows),
              );
      },
    );
  }

  /// Switches to the chat's computer, then opens [ref]'s Orchestrator Work
  /// Entry at its active chat, as the Orchestrator list does.
  Future<void> _openOrchestrator(
    BuildContext context,
    String computerId,
    DeviceChatRef ref,
    Future<void> Function(Widget page) showChat,
  ) => _showOrchestrator(context, computerId, showChat, (orchestrator) async {
    await orchestrator.refresh();
    final entry = orchestrator.entries
        .where((entry) => entry.id == ref.worktreeId)
        .firstOrNull;
    if (entry == null || !context.mounted) return false;
    return orchestrator.open(entry);
  });

  /// Switches to [computerId], then opens its Orchestrator chat with [open]
  /// and shows it while [open] reports a chat open.
  Future<void> _showOrchestrator(
    BuildContext context,
    String computerId,
    Future<void> Function(Widget page) showChat,
    Future<bool> Function(ComputerOrchestrator orchestrator) open,
  ) async {
    final controller = account.sessions.sessions[computerId];
    if (_opening || controller == null || !controller.chats.online) return;
    _opening = true;
    try {
      final selecting = account.select(computerId);
      if (!identical(account.sessions.selected, controller)) await selecting;
      final orchestrator = account.sessions.orchestrator;
      if (!context.mounted ||
          !identical(account.sessions.selected, controller) ||
          orchestrator == null) {
        return;
      }
      var opened = false;
      orchestrator.setVisible(true);
      try {
        opened = await open(orchestrator);
        if (!opened || !context.mounted) return;
        await showChat(
          DeviceChatScreen(
            model: orchestrator.chats,
            locationLabel: _orchestratorName(computerId),
          ),
        );
      } finally {
        orchestrator.setVisible(false);
        await orchestrator.leaveChat(refreshCatalog: opened);
      }
    } finally {
      _opening = false;
    }
  }

  /// Shows [saved], the chat as the phone saved it, until [controller]'s
  /// computer connects (true) or the page closes first (false). On true,
  /// [_open] hands [showChat] the live chat screen, which replaces this page
  /// in the shell: the shell keeps one page, so Back leaves the chat as from
  /// any other, and closing it completes only the live page's future. This
  /// page's future is then never completed, which nothing awaits any more.
  Future<bool> _savedUntilOnline(
    ComputerConnectController controller,
    Future<void> Function(Widget page) showChat,
    Widget saved,
  ) async {
    final online = Completer<bool>();
    void check() {
      if (controller.chats.online && !online.isCompleted) online.complete(true);
    }

    // The overview and the chats notify apart; either may report the
    // connection first.
    final changes = Listenable.merge([controller, controller.chats]);
    changes.addListener(check);
    try {
      _opening = true;
      final closed = showChat(saved).then((_) => false);
      check();
      return await Future.any([online.future, closed]);
    } finally {
      _opening = false;
      changes.removeListener(check);
    }
  }

  /// Switches to the chat's computer, so its overview and Home follow, then
  /// lets the shell host the chat with its navigation menu.
  Future<void> _open(
    BuildContext context,
    String computerId,
    DeviceChatRef ref,
    String? worktreeName,
    Future<void> Function(Widget page) showChat, {
    required Widget saved,
  }) async {
    final controller = account.sessions.sessions[computerId];
    if (_opening || controller == null) return;
    final fromSaved = !controller.chats.online;
    if (fromSaved &&
        !(controller.chats.feed.isSavedTranscript(ref.key) &&
            await _savedUntilOnline(controller, showChat, saved) &&
            context.mounted)) {
      return;
    }
    final workspaceContext = context.read<WorkspaceContext?>();
    _opening = true;
    try {
      // The Rust core selects when its service answers; the Dart account
      // selects at once and then persists the next cold-start choice, which
      // must not hold up the chat page on secure storage I/O.
      final selecting = account.select(computerId);
      if (!identical(account.sessions.selected, controller)) await selecting;
      // Open only what the current context still shows after switching
      // computers; selection listeners may have changed the shell, and a
      // later selection may have replaced this one. A saved page already on
      // screen opens the live chat even when the live roster no longer lists
      // it, so the computer's answer replaces the saved copy rather than
      // leaving it up for good.
      if (!context.mounted ||
          !identical(account.sessions.selected, controller) ||
          context.read<WorkspaceContext?>() != workspaceContext ||
          (!fromSaved &&
              !controller.scopeFor(workspaceContext).includesChat(ref))) {
        return;
      }
      controller.enterChat();
      final preview = _cachedTranscript(computerId, ref);
      await _showLive(
        controller,
        ref,
        showChat,
        () => DeviceChatScreen(
          model: controller.chats,
          locationLabel: worktreeName,
          worktree: controller.activityContext(ref),
          cachedTranscript: preview == null
              ? null
              : (chatKey: ref.key, preview: preview),
        ),
      );
    } finally {
      _opening = false;
    }
  }

  /// Opens [ref] on [controller]'s chats, which the caller entered, and lets
  /// the shell host [page], built once the open started.
  Future<void> _showLive(
    ComputerConnectController controller,
    DeviceChatRef ref,
    Future<void> Function(Widget page) showChat,
    Widget Function() page,
  ) async {
    final opening = controller.chats.open(ref);
    var generation = controller.chats.chats.selectionGeneration;
    try {
      await showChat(page());
      // The page owned the selection, including tab switches and reconnects
      // inside it. Read it as the shell leaves the page:
      // a chat opened after that, while this open finishes, keeps its own.
      generation = controller.chats.chats.selectionGeneration;
    } finally {
      // Navigation must not wait for hydration or a full overview refresh.
      // Generation checks keep retiring work off the next chat's selection.
      unawaited(opening.then((_) => controller.restoreOverview(generation)));
    }
  }
}
