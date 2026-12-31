import 'account_model.dart';

enum SetupStage { pairing, found, failed, searching, none, idle }

SetupStage setupStage({
  required List<SetupRow> rows,
  required String? notice,
  required bool accessDenied,
  required bool ready,
  required bool busy,
  required bool finding,
  required bool discovered,
}) {
  if (rows.any((row) => row.pairingCode != null)) return SetupStage.pairing;
  if (rows.isNotEmpty) return SetupStage.found;
  if (notice != null || accessDenied) return SetupStage.failed;
  if (finding) return SetupStage.searching;
  if (ready && discovered && !busy) return SetupStage.none;
  return busy ? SetupStage.searching : SetupStage.idle;
}

enum SetupStep { signIn, connect, approve }

SetupStep setupStepOf(SetupStage stage) =>
    stage == SetupStage.pairing ? SetupStep.approve : SetupStep.connect;

bool shouldSearchForComputers({
  required bool ready,
  required bool busy,
  required List<SetupRow> rows,
}) => ready && !busy && !rows.any((row) => row.busy || row.pairingCode != null);

final class SetupCompletion {
  bool _armed = false;
  bool _fired = false;

  bool observe({
    required bool ready,
    required bool hasComputers,
    required bool hasSelectedComputer,
  }) {
    if (_fired || !ready) return false;
    if (!_armed) {
      _armed = !hasComputers && !hasSelectedComputer;
      return false;
    }
    if (!hasComputers || !hasSelectedComputer) return false;
    _fired = true;
    return true;
  }
}
