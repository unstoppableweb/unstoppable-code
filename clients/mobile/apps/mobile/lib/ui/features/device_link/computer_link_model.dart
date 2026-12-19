import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView, CustomBotView, LinkPhase;
import 'package:flutter/foundation.dart';

typedef DesktopLinkPhase = LinkPhase;

/// The connection state and reconnect action for one computer.
abstract interface class ComputerLinkModel implements Listenable {
  DesktopLinkPhase get phase;
  int? get connectedSession;

  /// The computer's name from its hello, while one is known.
  String? get hostName;

  /// The connected computer offers voice calls to this phone.
  bool get voiceCall;

  /// The name the person gave the computer's Orchestrator, from its hello
  /// (CAN-10102); null means "Orchestrator".
  String? get orchestratorName;

  /// The avatar the person picked for the computer's Orchestrator, from its
  /// hello (CAN-10020); null means its own mark.
  BotGlyphView? get orchestratorGlyph;

  /// The computer's active custom Bots, which the menu lists under Agents
  /// beside the Orchestrator; empty from a computer that predates them.
  List<CustomBotView> get customBots;
  bool get reconnecting;
  Future<void> reconnect();

  /// Whether a reconnect has lasted long enough to show, for one screen.
  ReconnectNotice reconnectNotice({required bool foreground});
  void dispose();
}

/// Keeps brief foreground reconnects quiet on one screen.
abstract interface class ReconnectNotice implements Listenable {
  bool get visible;
  void setForeground(bool value);
  void dispose();
}
