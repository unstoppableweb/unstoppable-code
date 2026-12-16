import 'account_model.dart';

/// What setup shows, first match wins: a pairing code waiting for approval,
/// the computers found, a failure, a search in progress, an empty search, or
/// nothing searched yet.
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

/// The setup step a stage belongs to: Sign in is behind the person, so it is
/// Connect until a computer asks for approval.
enum SetupStep { signIn, connect, approve }

SetupStep setupStepOf(SetupStage stage) =>
    stage == SetupStage.pairing ? SetupStep.approve : SetupStep.connect;

/// Setup searches by itself once the saved computers have been read, unless
/// something is already in flight (a search, a connection or a pairing).
bool shouldSearchForComputers({
  required bool ready,
  required bool busy,
  required List<SetupRow> rows,
}) =>
    ready &&
    !busy &&
    // A code on screen waits for approval on the computer; searching again
    // could replace the row it belongs to.
    !rows.any((row) => row.busy || row.pairingCode != null);

/// Notices the moment first setup succeeds: the account had no computers
/// when setup became ready, and now one is saved and selected. A returning
/// person, whose computer was saved before, never arms it. Fires once.
final class SetupCompletion {
  bool _armed = false;
  bool _fired = false;

  /// Feeds the account's state; true exactly once, when setup completes.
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
