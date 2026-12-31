import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView, CustomBotView, DecisionsSupport, LinkPhase;
import 'package:flutter/foundation.dart';

typedef DesktopLinkPhase = LinkPhase;

abstract interface class ComputerLinkModel implements Listenable {
  DesktopLinkPhase get phase;
  int? get connectedSession;

  String? get hostName;

  bool get voiceCall;

  String? get orchestratorName;

  BotGlyphView? get orchestratorGlyph;

  List<CustomBotView> get customBots;

  DecisionsSupport get decisions;
  int get botsChanges;
  bool get reconnecting;
  Future<void> reconnect();

  ReconnectNotice reconnectNotice({required bool foreground});
  void dispose();
}

abstract interface class ReconnectNotice implements Listenable {
  bool get visible;
  void setForeground(bool value);
  void dispose();
}
