import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';

import '../chats_screen.dart';
import '../chats_view_model.dart';
import 'orchestrator/model.dart';

const _openingMessageWait = Duration(seconds: 15);

enum OpeningMessage { sent, parked, lost }

Future<OpeningMessage> sendOpeningMessage(
  DeviceChatsViewModel model,
  String text,
) async {
  final ref = model.state?.ref;
  if (ref == null) return OpeningMessage.lost;
  final previous = model.draft;
  final pendingBefore = model.chats.pendingSend?.id;
  model.setDraft(text);
  bool settled() => model.canSend || model.state?.ref.key != ref.key;
  if (!settled()) {
    final ready = Completer<void>();
    void check() {
      if (settled() && !ready.isCompleted) ready.complete();
    }

    model.addListener(check);
    try {
      await ready.future.timeout(_openingMessageWait, onTimeout: () {});
    } finally {
      model.removeListener(check);
    }
  }
  final sent =
      (model.canSend &&
          model.state?.ref.key == ref.key &&
          await model.send(chat: ref)) ||
      switch (model.chats.pendingSend) {
        final pending? =>
          pending.id != pendingBefore &&
              pending.ref.key == ref.key &&
              pending.text == text,
        null => false,
      };
  if (model.state?.ref.key != ref.key) {
    model.drafts.setDraft(ref, previous);
    return sent ? OpeningMessage.sent : OpeningMessage.lost;
  }
  model.setDraft(switch ((sent, previous.trim().isEmpty)) {
    (true, _) => previous,
    (false, true) => text,
    (false, false) => '$previous\n\n$text',
  });
  return sent ? OpeningMessage.sent : OpeningMessage.parked;
}

bool _handedOff(OpeningMessage? message, {required bool showing}) =>
    switch (message) {
      null || OpeningMessage.sent => true,
      OpeningMessage.parked => showing,
      OpeningMessage.lost => false,
    };

Future<bool> openOrchestratorChat(
  BuildContext context,
  ComputerOrchestrator orchestrator, {
  String? message,
  bool startVoiceMode = false,
  VoidCallback? onOpened,
}) async {
  var opened = false;
  orchestrator.setVisible(true);
  try {
    await orchestrator.refresh();
    opened = await orchestrator.openPrimary();
    if (!opened || !context.mounted) return opened;
    final sent = message == null
        ? null
        : await sendOpeningMessage(orchestrator.chats, message);
    if (_handedOff(sent, showing: context.mounted)) onOpened?.call();
    if (!context.mounted) return true;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => DeviceChatScreen(
          model: orchestrator.chats,
          locationLabel: orchestratorDisplayName(
            orchestrator.chats.connection.orchestratorName,
          ),
          startVoiceMode: startVoiceMode,
        ),
      ),
    );
    return true;
  } finally {
    orchestrator.setVisible(false);
    await orchestrator.leaveChat(refreshCatalog: opened);
  }
}

Future<void> Function(Widget page) recentPageHost(NavigatorState navigator) {
  Route<void>? shown;
  return (page) {
    final route = MaterialPageRoute<void>(builder: (_) => page);
    final previous = shown;
    shown = route;
    if (previous != null && previous.isActive) {
      navigator.replace(oldRoute: previous, newRoute: route);
      return route.popped;
    }
    return navigator.push(route);
  };
}
