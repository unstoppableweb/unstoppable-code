import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/chat_message.dart';

import '../../chats_view_model.dart';

typedef OrchestratorEntry = core.OrchestratorEntryView;

typedef OrchestratorPrimary = core.OrchestratorPrimaryView;

abstract interface class ComputerOrchestrator implements Listenable {
  DeviceChatsViewModel get chats;

  List<OrchestratorEntry> get entries;

  OrchestratorPrimary? get primary;

  List<AskUserQuestionState> pendingFor(String chatId);

  void setVisible(bool value);

  Future<void> refresh();

  Future<bool> open(OrchestratorEntry? entry);

  Future<bool> openPrimary();

  Future<void> leaveChat({bool refreshCatalog = true});

  void dispose();
}
