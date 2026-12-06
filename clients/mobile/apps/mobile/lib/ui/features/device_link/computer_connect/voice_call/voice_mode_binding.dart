import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart'
    show VoiceChatTarget, VoiceService;
import 'package:flutter/material.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/services/voice_call_platform.dart';
import 'package:mobile/ui/core/navigation/app_route_scope.dart';
import 'package:provider/provider.dart';

import '../../computer_link_model.dart';
import '../account_model.dart';
import 'voice_mode_controller.dart';
import 'voice_mode_controls.dart';

/// Voice mode for one computer chat's composer. Owns the chat's
/// [VoiceModeController]: offered while the computer serves voice mode to
/// this phone and the chat takes messages, ended when the chat changes or
/// the screen goes away, and kept through backgrounding and screen lock.
///
/// [builder] gets the composer's voice mode button and, while voice mode
/// runs, the row that replaces the draft; both null where it isn't offered.
class VoiceModeBinding extends StatefulWidget {
  const VoiceModeBinding({
    super.key,
    required this.connection,
    required this.chat,
    required this.writable,
    required this.builder,
    this.autoStart = false,
  });

  /// The computer's connection: whether it serves voice mode, and its name.
  final ComputerLinkModel connection;

  /// The chat voice mode talks to; null while none is selected.
  final DeviceChatRef? chat;

  /// The chat takes messages now (online, not closed or read-only).
  final bool writable;

  /// Starts voice mode as soon as it can, once: a call placed from the
  /// computer screen.
  final bool autoStart;
  final Widget Function(BuildContext context, Widget? button, Widget? row)
  builder;

  @override
  State<VoiceModeBinding> createState() => _VoiceModeBindingState();
}

class _VoiceModeBindingState extends State<VoiceModeBinding> {
  VoiceModeController? _controller;
  String? _chatKey;
  late bool _autoStart = widget.autoStart;
  bool _autoStartQueued = false;

  @override
  void initState() {
    super.initState();
    widget.connection.addListener(_connectionChanged);
  }

  void _connectionChanged() {
    _sync();
    if (mounted) setState(() {});
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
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
        _controller = VoiceModeController(
          service: service,
          platform: platform,
          target: VoiceChatTarget(
            projectId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.id,
          ),
          computerName: widget.connection.hostName ?? 'your computer',
        )..addListener(_changed);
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

  void _changed() {
    final controller = _controller;
    if (controller == null || !mounted) return;
    final issue = controller.takeIssue();
    if (issue != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        ScaffoldMessenger.of(context)
          ..hideCurrentSnackBar()
          ..showSnackBar(SnackBar(content: Text(voiceModeIssueMessage(issue))));
      });
    }
    setState(() {});
  }

  void _dropController() {
    final controller = _controller;
    _controller = null;
    if (controller == null) return;
    controller.removeListener(_changed);
    controller.dispose();
  }

  @override
  void dispose() {
    widget.connection.removeListener(_connectionChanged);
    _dropController();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    if (controller == null || !widget.connection.voiceCall) {
      return widget.builder(context, null, null);
    }
    final active = controller.state.active;
    return widget.builder(
      context,
      active
          ? null
          : VoiceModeButton(
              onPressed: _offered ? () => unawaited(controller.start()) : null,
            ),
      active ? VoiceModeRow(controller: controller) : null,
    );
  }
}
