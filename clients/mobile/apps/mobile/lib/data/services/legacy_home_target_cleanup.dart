import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

const legacyHomeTargetKeyPrefix = 'canopy.home_target.';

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
