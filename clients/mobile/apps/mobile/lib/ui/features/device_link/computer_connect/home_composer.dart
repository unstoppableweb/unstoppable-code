import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_action.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/services/speech_recognizer.dart';
import 'package:mobile/ui/core/chat/widgets/chat_input.dart';
import 'package:mobile/ui/core/chat/widgets/voice_composer_binding.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';

import 'account_model.dart';
import 'controller.dart';
import 'home_delivery_notice.dart';
import 'home_launcher.dart';
import 'home_openers.dart';
import 'voice_call/voice_mode_controls.dart';

enum _Busy { sending, startingVoice }

class ComputerHomeComposer extends StatefulWidget {
  const ComputerHomeComposer({
    super.key,
    required this.account,
    required this.controller,
    required this.computerId,
    required this.workspaceContext,
    this.speechRecognizer,
  });
  final ComputerAccountModel account;
  final ComputerConnectController controller;
  final String computerId;
  final WorkspaceContext workspaceContext;
  final SpeechRecognizer? speechRecognizer;

  @override
  State<ComputerHomeComposer> createState() => _ComputerHomeComposerState();
}

class _ComputerHomeComposerState extends State<ComputerHomeComposer> {
  _Busy? _busy;
  String? _error;

  ComputerHomeLauncher get _launcher => widget.account.sessions.homeLauncher;

  TextEditingController get _draft =>
      _launcher.draftFor(widget.workspaceContext);

  String get _orchestratorUnavailable =>
      "$_orchestratorName isn't available on this computer right now. Try again.";
  String get _openFailed =>
      "Couldn't open a chat with $_orchestratorName. Try again.";

  void _handedOff(TextEditingController draft) {
    draft.clear();
    if (mounted) setState(() => _busy = null);
  }

  void _voiceOpened() {
    if (mounted) setState(() => _busy = null);
  }

  Future<void> _send() async {
    final draft = _draft;
    final text = draft.text.trim();
    if (text.isEmpty || _busy != null) return;
    setState(() {
      _busy = _Busy.sending;
      _error = null;
    });
    try {
      final orchestrator = widget.account.sessions.orchestrator;
      if (orchestrator == null) return _fail(_orchestratorUnavailable);
      final opened = await openOrchestratorChat(
        context,
        orchestrator,
        message: text,
        onOpened: () => _handedOff(draft),
      );
      if (!opened) _fail(_openFailed);
    } catch (error) {
      debugPrint('Home could not open an Orchestrator chat: $error');
      _fail(_openFailed);
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  Future<void> _startVoice() async {
    if (_busy != null) return;
    setState(() {
      _busy = _Busy.startingVoice;
      _error = null;
    });
    try {
      final orchestrator = widget.account.sessions.orchestrator;
      if (orchestrator == null) return _fail(_orchestratorUnavailable);
      final opened = await openOrchestratorChat(
        context,
        orchestrator,
        startVoiceMode: true,
        onOpened: _voiceOpened,
      );
      if (!opened) {
        _fail(
          "Couldn't open a chat with $_orchestratorName for voice mode. Try again.",
        );
      }
    } catch (error) {
      debugPrint('Home could not open an Orchestrator chat: $error');
      _fail(_openFailed);
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  void _fail(String message) {
    if (mounted) setState(() => _error = message);
  }

  String get _orchestratorName => orchestratorDisplayName(
    widget.controller.chats.connection.orchestratorName,
  );

  List<Widget> _notices() {
    final launcher = _launcher;
    return [
      if (_error case final error?)
        InlineNotice(glyph: CanopyGlyph.circleInfo, state: error),
      if (launcher.error case final error?)
        InlineNotice(glyph: CanopyGlyph.circleInfo, state: error),
      if (launcher.pendingRef != null)
        HomeDeliveryNotice(
          launcher: launcher,
          controller: widget.controller,
          workspaceContext: widget.workspaceContext,
        ),
    ];
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([
      widget.controller,
      widget.controller.chats,
      _launcher,
    ]),
    builder: (context, _) {
      final controller = widget.controller;
      final online = controller.chats.online;
      final busy = _busy != null || _launcher.busy;
      final notices = _notices();
      final input = VoiceComposerBinding(
        draft: _draft,
        target: 'home:${widget.computerId}:${widget.workspaceContext}',
        active: online && !busy,
        recognizer: widget.speechRecognizer,
        builder: (context, voice) => PillChatInput(
          key: const ValueKey('home-composer'),
          leading: _OrchestratorFace(
            avatar: controller.chats.connection.orchestratorGlyph,
            name: _orchestratorName,
            onTap: HomeNavigationScope.maybeOf(context)?.openOrchestrator,
          ),
          controller: _draft,
          sending: busy,
          enabled: online && !busy && !controller.scopePending,
          voice: voice,
          voiceEnabled: online && !busy,
          voiceModeButton: controller.chats.connection.voiceCall
              ? VoiceModeButton(
                  onPressed: online && !busy
                      ? () {
                          unawaited(voice.abandon());
                          unawaited(_startVoice());
                        }
                      : null,
                )
              : null,
          onSend: () {
            unawaited(voice.abandon());
            unawaited(_send());
          },
          hintText: _busy == _Busy.startingVoice
              ? 'Starting voice mode…'
              : 'Ask $_orchestratorName…',
        ),
      );
      return Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (notices.isNotEmpty)
            Flexible(
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(8, 8, 8, 0),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  spacing: 8,
                  children: notices,
                ),
              ),
            ),
          _DockShadow(child: input),
        ],
      );
    },
  );
}

class _OrchestratorFace extends StatelessWidget {
  const _OrchestratorFace({
    required this.avatar,
    required this.name,
    required this.onTap,
  });

  static const double _size = 32;

  final BotGlyphView? avatar;
  final String name;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    const side = CanopyComposerAction.touchTarget;
    final face = SizedBox.square(
      dimension: side,
      child: Center(
        child: OrchestratorAvatar(avatar: avatar, size: _size),
      ),
    );
    final onTap = this.onTap;
    if (onTap == null) return ExcludeSemantics(child: face);
    return Semantics(
      button: true,
      label: 'Open $name',
      excludeSemantics: true,
      child: CanopyPressable(
        key: const ValueKey('home-composer-orchestrator'),
        onTap: onTap,
        borderRadius: BorderRadius.circular(side / 2),
        child: face,
      ),
    );
  }
}

class _DockShadow extends StatelessWidget {
  const _DockShadow({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) => Stack(
    children: [
      Positioned.fill(
        child: Padding(
          padding: const EdgeInsets.all(8),
          child: DecoratedBox(
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(28),
              boxShadow: CanopyCard.shadow(context, raised: true),
            ),
          ),
        ),
      ),
      child,
    ],
  );
}
