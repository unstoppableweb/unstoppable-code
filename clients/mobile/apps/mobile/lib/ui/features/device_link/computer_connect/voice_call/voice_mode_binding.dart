import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart'
    show BotIdentityView, VoiceChatTarget, VoiceService;
import 'package:flutter/material.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/services/voice_call_platform.dart';
import 'package:mobile/ui/core/navigation/app_route_scope.dart';
import 'package:mobile/ui/core/navigation/home_back_handlers.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:provider/provider.dart';

import '../../computer_link_model.dart';
import '../account_model.dart';
import 'voice_mode_bar.dart';
import 'voice_mode_controller.dart';
import 'voice_mode_controls.dart';
import 'voice_greetings.dart';
import 'voice_mode_focal.dart';
import 'voice_mode_presentation.dart';
import 'voice_mode_view.dart';

typedef VoiceModeParts = ({
  Widget? button,

  Widget? bar,

  Widget? view,

  Widget? notice,
});

class VoiceModeBinding extends StatefulWidget {
  const VoiceModeBinding({
    super.key,
    required this.connection,
    required this.chat,
    required this.writable,
    required this.builder,
    this.title,
    this.bot,
    this.attention,
    this.autoStart = false,
  });

  static const double viewBreakpoint = 640;

  final ComputerLinkModel connection;

  final DeviceChatRef? chat;

  final String? title;

  final BotIdentityView? bot;

  final Object? attention;

  final bool writable;

  final bool autoStart;
  final Widget Function(BuildContext context, VoiceModeParts voice) builder;

  @override
  State<VoiceModeBinding> createState() => _VoiceModeBindingState();
}

enum _Presentation { view, bar }

class _VoiceModeBindingState extends State<VoiceModeBinding>
    with WidgetsBindingObserver {
  VoiceModeController? _controller;
  StreamSubscription<void>? _shows;
  String? _chatKey;
  late bool _autoStart = widget.autoStart;
  bool _autoStartQueued = false;

  _Presentation? _override;

  bool _viewShown = false;
  HomeBackHandlers? _backHandlers;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.connection.addListener(_connectionChanged);
  }

  void _connectionChanged() {
    _sync();
    if (mounted) setState(() {});
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _controller?.setForeground(state == AppLifecycleState.resumed);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final handlers = HomeNavigationScope.maybeOf(context)?.backHandlers;
    if (handlers != _backHandlers) {
      _backHandlers?.remove(_consumeBack);
      _backHandlers = handlers;
      handlers?.add(_consumeBack);
    }
    _sync();
  }

  @override
  void didUpdateWidget(VoiceModeBinding old) {
    super.didUpdateWidget(old);
    if (!identical(old.connection, widget.connection)) {
      old.connection.removeListener(_connectionChanged);
      widget.connection.addListener(_connectionChanged);
    }
    if (widget.attention != null && widget.attention != old.attention) {
      _minimize();
    }
    _sync();
  }

  bool get _offered =>
      widget.connection.voiceCall && widget.writable && widget.chat != null;

  void _sync() {
    final chat = widget.chat;
    if (chat?.key != _chatKey) {
      _dropController();
      _chatKey = chat?.key;
    }
    if (_controller == null && chat != null) {
      final service = _service();
      final platform = context.read<VoiceCallPlatform?>();
      if (service != null && platform != null) {
        final controller = _controller = VoiceModeController(
          service: service,
          platform: platform,
          target: VoiceChatTarget(
            projectId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.id,
          ),
          computerName: widget.connection.hostName,
          greetings: context.read<VoiceGreetingMemory?>(),
        )..addListener(_changed);
        final lifecycle = WidgetsBinding.instance.lifecycleState;
        controller.setForeground(
          lifecycle == null || lifecycle == AppLifecycleState.resumed,
        );
        _shows = controller.showRequests.listen((_) {
          if (mounted) setState(() => _override = _Presentation.view);
        });
      }
    }
    final controller = _controller;
    if (controller != null && controller.state.active && !_offered) {
      scheduleMicrotask(() => unawaited(controller.end()));
    }
    if (_autoStart && !_autoStartQueued && controller != null && _offered) {
      _autoStartQueued = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _autoStartQueued = false;
        if (!mounted || !_autoStart || !AppRouteScope.isCurrentOf(context)) {
          return;
        }
        _autoStart = false;
        unawaited(controller.start());
      });
    }
  }

  VoiceService? _service() => context
      .read<ComputerAccountModel?>()
      ?.sessions
      .voiceFor(widget.connection);

  (bool, Object?)? _built;

  void _changed() {
    final controller = _controller;
    if (controller == null || !mounted) return;
    final state = controller.state;
    if (!state.active) _override = null;
    final built = (state.active, state.issue);
    if (built == _built) return;
    _built = built;
    setState(() {});
  }

  void _minimize() {
    if (!_viewShown) return;
    setState(() => _override = _Presentation.bar);
  }

  void _expand() => setState(() => _override = _Presentation.view);

  bool _consumeBack() {
    if (!_viewShown || ModalRoute.of(context)?.isCurrent == false) {
      return false;
    }
    _minimize();
    return true;
  }

  void _start(VoiceModeController controller) {
    unawaited(controller.start());
  }

  void _dropController() {
    final controller = _controller;
    _controller = null;
    _override = null;
    _built = null;
    unawaited(_shows?.cancel());
    _shows = null;
    if (controller == null) return;
    controller.removeListener(_changed);
    controller.dispose();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _backHandlers?.remove(_consumeBack);
    widget.connection.removeListener(_connectionChanged);
    _dropController();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final controller = _controller;
      if (controller == null || !widget.connection.voiceCall) {
        _viewShown = false;
        return widget.builder(context, (
          button: null,
          bar: null,
          view: null,
          notice: null,
        ));
      }
      final state = controller.state;
      final active = state.active;
      final expanded =
          active &&
          (_override ??
                  (constraints.maxWidth < VoiceModeBinding.viewBreakpoint
                      ? _Presentation.view
                      : _Presentation.bar)) ==
              _Presentation.view;
      if (expanded && !_viewShown) {
        WidgetsBinding.instance.addPostFrameCallback(
          (_) => FocusManager.instance.primaryFocus?.unfocus(),
        );
      }
      _viewShown = expanded;
      final projectId = widget.chat?.projectId;
      final agentName = voiceAgentName(
        widget.bot,
        projectId,
        orchestratorName: widget.connection.orchestratorName,
      );
      final issue = state.issue;
      return widget.builder(context, (
        button: active
            ? null
            : VoiceModeButton(
                onPressed: _offered ? () => _start(controller) : null,
              ),
        bar: active
            ? VoiceModeBar(
                controller: controller,
                identity: VoiceModeIdentity(
                  bot: widget.bot,
                  projectId: projectId,
                  size: 24,
                ),
                agentName: agentName,
                onExpand: _expand,
              )
            : null,
        view: expanded
            ? PopScope(
                canPop: false,
                onPopInvokedWithResult: (didPop, _) {
                  if (!didPop) _minimize();
                },
                child: VoiceModeView(
                  controller: controller,
                  title: widget.title ?? widget.chat?.title ?? '',
                  agentName: agentName,
                  identity: VoiceModeIdentity(
                    bot: widget.bot,
                    projectId: projectId,
                    size: 132,
                  ),
                  onMinimize: _minimize,
                ),
              )
            : null,
        notice: !active && issue != null
            ? VoiceModeIssueNotice(
                issue: issue,
                onRetry: _offered ? () => _start(controller) : null,
                onDismiss: controller.dismissIssue,
              )
            : null,
      ));
    },
  );
}
