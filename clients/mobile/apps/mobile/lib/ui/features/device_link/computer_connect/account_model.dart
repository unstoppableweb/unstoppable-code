import 'package:computer_connect_core/computer_connect_core.dart'
    show DecisionsService, SetupRow, SwitcherRow, VoiceService;
import 'package:flutter/widgets.dart';
import 'package:mobile/device_link/desktop/saved_computer.dart';
import '../computer_link_model.dart';
import 'controller.dart';
import 'home_launcher.dart';
import 'orchestrator/model.dart';

export 'package:computer_connect_core/computer_connect_core.dart'
    show SetupRow, StatusTone, SwitcherRow;

abstract interface class ComputerAccountModel implements Listenable {
  ComputerSessions get sessions;

  bool get ready;
  bool get busy;
  bool get finding;
  bool get accessDenied;

  bool get discovered;

  bool get offline;

  bool get hasSelectedComputer;

  String? get error;

  String? get notice;
  String? get selectedName;

  List<SavedComputer> get computers;

  List<SavedComputer> get selectableComputers;

  List<SavedComputer> get connectedComputers;

  List<SetupRow> get setupRows;

  SwitcherRow switcherRow(SavedComputer computer);

  Future<void> restore();
  Future<void> findComputers();
  Future<void> connect(String id);
  Future<void> select(String id);
  Future<void> disconnect(String id);
  Future<void> forget(String id);

  Future<void> cancelConnect(String id);

  Future<void> lifecycleChanged(AppLifecycleState state);
  void dispose();
}

abstract interface class ComputerSessions implements Listenable {
  ComputerConnectController? get selected;
  String? get selectedId;
  Map<String, ComputerConnectController> get sessions;
  ComputerOrchestrator? get orchestrator;
  ComputerHomeLauncher get homeLauncher;

  VoiceService? voiceFor(ComputerLinkModel connection);

  DecisionsService? decisionsFor(String computerId);
}
