import 'dart:async';

import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/data/services/push_messaging.dart';
import 'package:mobile/services/push_deep_link.dart';
import 'package:mobile/services/push_message_coordinator.dart';
import 'package:mobile/ui/core/external_links.dart';
import 'package:mobile/ui/core/navigation/home_chat_open_request.dart';
import 'package:mobile/ui/core/navigation/push_decision_resolver.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';

class PushTapBinding extends StatefulWidget {
  const PushTapBinding({
    super.key,
    required this.coordinator,
    required this.child,
    this.openUrl = openExternalUrl,
  });

  final PushMessageCoordinator coordinator;
  final Widget child;

  final Future<void> Function(String url) openUrl;

  @override
  State<PushTapBinding> createState() => _PushTapBindingState();
}

class _PushTapBindingState extends State<PushTapBinding> {
  final _requests = HomeChatOpenRequests();

  PushMessage? _current;
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    widget.coordinator.pendingTap.addListener(_onPendingTapChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _onPendingTapChanged();
    });
  }

  @override
  void dispose() {
    widget.coordinator.pendingTap.removeListener(_onPendingTapChanged);
    _requests.dispose();
    super.dispose();
  }

  void _onPendingTapChanged() => unawaited(_handlePendingTap());

  Future<void> _handlePendingTap() async {
    final message = widget.coordinator.pendingTap.value;
    if (message == null || message == _current) return;
    _current = message;
    final generation = ++_generation;
    bool isCurrent() => mounted && generation == _generation;
    var handled = false;
    try {
      final runUrl = cloudRunPushUrl(message.data, AppConfig.apiBaseUrl);
      if (runUrl != null) {
        await widget.openUrl(runUrl);
        handled = true;
      } else if (mounted) {
        final home = _showHome();
        final since = _requests.navigation;
        bool stillHome() => isCurrent() && _isOn(home);
        await _openDecision(
          message,
          () => stillHome() && _requests.navigation == since,
        );
        await _openComputerChat(message, stillHome, since: since);
        handled = mounted;
      } else {
        handled = true;
      }
    } catch (_) {
      if (isCurrent()) {
        try {
          _showHome();
          handled = true;
        } catch (_) {}
      }
    } finally {
      if (generation == _generation) {
        _current = null;
        if (handled && widget.coordinator.pendingTap.value == message) {
          widget.coordinator.clearPendingTap();
        }
      }
    }
  }

  Future<void> _openComputerChat(
    PushMessage message,
    bool Function() isCurrent, {
    required int since,
  }) async {
    final target = computerChatPushTarget(message.data);
    if (target == null) return;
    final router = context.read<PushChatRouter?>();
    if (router == null) return;
    final chat = await router.resolve(
      computerId: target.computerId,
      clientChatId: target.clientChatId,
      workspaceContext: context.read<WorkspaceContext?>(),
    );
    if (chat == null || !isCurrent()) return;
    _requests.request(chat, since: since);
  }

  Future<void> _openDecision(
    PushMessage message,
    bool Function() isCurrent,
  ) async {
    final target = botDecisionPushTarget(message.data);
    if (target == null) return;
    final open = await context.read<PushDecisionResolver?>()?.call(
      computerId: target.computerId,
      decisionId: target.decisionId,
    );
    if (open == null || !mounted || !isCurrent()) return;
    open(context);
  }

  HomeTab _showHome() {
    Navigator.of(context).popUntil((route) => route.isFirst);
    final controller = context.read<HomeTabController>();
    final home = controller.tabs.contains(HomeTab.chat)
        ? HomeTab.chat
        : controller.tabs.first;
    controller.select(home);
    return home;
  }

  bool _isOn(HomeTab home) =>
      context.read<HomeTabController>().value == home &&
      !Navigator.of(context).canPop();

  @override
  Widget build(BuildContext context) =>
      ListenableProvider<HomeChatOpenRequests>.value(
        value: _requests,
        child: widget.child,
      );
}
