import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';

import '../chats_screen.dart';
import '../chats_view_model.dart';
import 'orchestrator/model.dart';

/// How long an opened chat may take to accept Home's message before the
/// message waits in the chat's composer instead.
const _openingMessageWait = Duration(seconds: 15);

/// Where Home's message ended up after [sendOpeningMessage].
enum OpeningMessage {
  /// The computer has or may have it.
  sent,

  /// Not sent; it waits in the open chat's draft for the chat screen.
  parked,

  /// Neither: no chat was open, or another chat opened meanwhile.
  lost,
}

/// Sends [text] as the open chat's next message once it takes messages,
/// keeping the chat's own unsent draft. A message that isn't sent joins that
/// draft instead.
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
  // `send` is true when the computer has or may have it. A send this call
  // started whose delivery is unconfirmed shows as pending in the chat;
  // parking its text too would invite sending it twice.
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
  // A late confirmation clears only the sent text, so the draft can return.
  if (model.state?.ref.key != ref.key) {
    // Another chat opened meanwhile: this one gets its own draft back.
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

/// Whether Home's part is done: the message was sent, or it waits in a chat
/// the user is about to see.
bool _handedOff(OpeningMessage? message, {required bool showing}) =>
    switch (message) {
      null || OpeningMessage.sent => true,
      OpeningMessage.parked => showing,
      OpeningMessage.lost => false,
    };

/// Opens the Orchestrator's Primary chat (a new chat when the computer has
/// none), sends [message] into it when there is one, and shows it, with
/// voice mode listening when [startVoiceMode]. [onOpened]
/// runs once the message was sent or waits in the chat about to show, even
/// when Home went away meanwhile. Whether a chat opened.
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

/// Hosts the pages one Recent row's open shows, as the shell's single page
/// does: a row opened while its computer connects shows the saved copy, then
/// the live chat, which replaces it so Back leaves the chat in one step. The
/// replaced page's future never completes; the open no longer awaits it.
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
