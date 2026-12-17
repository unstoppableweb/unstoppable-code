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

/// What voice mode puts on a chat screen; each null where it doesn't show.
typedef VoiceModeParts = ({
  /// The composer control that starts voice mode.
  Widget? button,

  /// Replaces the draft while voice mode runs, also under the view so the
  /// composer doesn't change when it minimizes.
  Widget? bar,

  /// Covers the chat while voice mode runs on a narrow screen.
  Widget? view,

  /// Why voice mode last stopped, above the composer.
  Widget? notice,
});

/// Voice mode for one computer chat. Owns the chat's [VoiceModeController]:
/// offered while the computer serves voice mode to this phone and the chat
/// takes messages, ended when the chat changes or the screen goes away, and
/// kept through backgrounding and screen lock.
///
/// Below [viewBreakpoint] a running call shows full screen; at or above it,
/// as the composer's bar. Expand and Minimize override that until the call
/// ends, also across rotation. While the view shows, Back minimizes it, and
/// so does a new [attention] (a question or decision the chat waits on),
/// which renders in the chat under the view.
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

  /// The computer's connection: whether it serves voice mode, and its name.
  final ComputerLinkModel connection;

  /// The chat voice mode talks to; null while none is selected.
  final DeviceChatRef? chat;

  /// The chat's title, for the view's header.
  final String? title;

  /// The chat's Bot, for its glyph.
  final BotIdentityView? bot;

  /// Identifies the prompts the chat waits on the person for; null when
  /// none. A change to a non-null value minimizes the view.
  final Object? attention;

  /// The chat takes messages now (online, not closed or read-only).
  final bool writable;

  /// Starts voice mode as soon as it can, once: a call placed from the
  /// computer screen.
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

  /// Expand or Minimize, until the call ends.
  _Presentation? _override;

  /// Whether the last build showed the view.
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
    // Another route covering this one keeps the call; only leaving ends it.
    _sync();
  }

  @override
  void didUpdateWidget(VoiceModeBinding old) {
    super.didUpdateWidget(old);
    if (!identical(old.connection, widget.connection)) {
      old.connection.removeListener(_connectionChanged);
      widget.connection.addListener(_connectionChanged);
    }
    // A question or decision renders in the chat: don't hide it.
    if (widget.attention != null && widget.attention != old.attention) {
      _minimize();
    }
    _sync();
  }

  bool get _offered =>
      widget.connection.voiceCall && widget.writable && widget.chat != null;

  /// Builds the controller for the selected chat, ending voice mode in any
  /// other chat, and starts a call placed from the computer screen.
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
        // Opened from the call's notification: show the call.
        _shows = controller.showRequests.listen((_) {
          if (mounted) setState(() => _override = _Presentation.view);
        });
      }
    }
    final controller = _controller;
    // A chat that stopped taking messages, or a computer that stopped
    // serving voice mode, ends it; a disconnect ends the call on its own.
    if (controller != null && controller.state.active && !_offered) {
      // Outside the build that noticed it.
      scheduleMicrotask(() => unawaited(controller.end()));
    }
    if (_autoStart && !_autoStartQueued && controller != null && _offered) {
      _autoStartQueued = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _autoStartQueued = false;
        // A route that isn't current yet starts once it is: becoming
        // current runs this sync again.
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

  /// What the parts depend on; the bar and view follow the controller
  /// themselves, so a caption doesn't rebuild the whole chat.
  (bool, Object?)? _built;

  void _changed() {
    final controller = _controller;
    if (controller == null || !mounted) return;
    final state = controller.state;
    // Expand and Minimize last for one call.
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

  /// Back minimizes the view in the home shell, which handles Back itself.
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
  // Always under the same LayoutBuilder, so voice mode becoming available
  // never remounts the chat it wraps.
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
        // The keyboard goes down: the view covers the draft.
        WidgetsBinding.instance.addPostFrameCallback(
          (_) => FocusManager.instance.primaryFocus?.unfocus(),
        );
      }
      _viewShown = expanded;
      final projectId = widget.chat?.projectId;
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
                agentName: voiceAgentName(widget.bot, projectId),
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
                  agentName: voiceAgentName(widget.bot, projectId),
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
