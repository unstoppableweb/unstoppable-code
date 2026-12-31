import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:mobile/services/satisfaction/satisfaction_policy.dart';
import 'package:mobile/ui/features/satisfaction/view_models/satisfaction_prompt_controller.dart';
import 'package:mobile/ui/features/satisfaction/views/satisfaction_prompt_host.dart';
import 'package:provider/provider.dart';

import 'chats_view_model.dart';

bool deviceChatIsQuiet(DeviceChatsViewModel model) {
  final state = model.state;
  return state != null &&
      model.online &&
      state.hasMessages &&
      !state.closed &&
      !state.running &&
      !state.awaitingInput &&
      model.pendingQuestionsFor(state.ref.id).isEmpty &&
      !model.chats.loading &&
      !model.chats.sending &&
      model.chats.pendingSend == null &&
      model.error == null &&
      model.chats.error == null &&
      state.runtimeError == null;
}

class DeviceChatSatisfactionHost extends StatefulWidget {
  const DeviceChatSatisfactionHost({
    super.key,
    required this.model,
    required this.child,
  });

  final DeviceChatsViewModel model;
  final Widget child;

  @override
  State<DeviceChatSatisfactionHost> createState() =>
      _DeviceChatSatisfactionHostState();
}

class _DeviceChatSatisfactionHostState
    extends State<DeviceChatSatisfactionHost> {
  SatisfactionPromptController? _controller;
  StreamSubscription<String>? _turns;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final controller = Provider.of<SatisfactionPromptController?>(
      context,
      listen: false,
    );
    if (!identical(controller, _controller)) {
      _controller = controller;
      _watch();
    }
  }

  @override
  void didUpdateWidget(DeviceChatSatisfactionHost oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.model, widget.model)) _watch();
  }

  void _watch() {
    _stopWatching();
    final controller = _controller;
    if (controller == null) return;
    final model = widget.model;
    _turns = model.chats.reader.successfulTurns.listen(
      (turn) => unawaited(controller.recordSuccessfulTurn(turn)),
    );
  }

  void _stopWatching() {
    unawaited(_turns?.cancel());
    _turns = null;
  }

  @override
  void dispose() {
    _stopWatching();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.model,
    builder: (context, child) => SatisfactionPromptHost(
      surface: SatisfactionSurface.remoteChat,
      isQuiet: deviceChatIsQuiet(widget.model),
      child: child!,
    ),
    child: widget.child,
  );
}
