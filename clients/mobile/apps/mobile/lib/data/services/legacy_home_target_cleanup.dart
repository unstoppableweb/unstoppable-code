import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// The prefix of the Home send targets an earlier build remembered per
/// computer. Home now always sends to the Orchestrator, so they are dead.
const legacyHomeTargetKeyPrefix = 'canopy.home_target.';

/// Removes the Home send targets an earlier build stored. Safe to run on
/// every launch: once they are gone it removes nothing. A failure is only
/// logged; the keys are harmless and the next launch tries again.
Future<void> deleteLegacyHomeTargets() async {
  try {
    final prefs = await SharedPreferences.getInstance();
    final keys = prefs
        .getKeys()
        .where((key) => key.startsWith(legacyHomeTargetKeyPrefix))
        .toList();
    for (final key in keys) {
      await prefs.remove(key);
    }
  } catch (error) {
    debugPrint('Could not remove old Home targets: $error');
  }
}
