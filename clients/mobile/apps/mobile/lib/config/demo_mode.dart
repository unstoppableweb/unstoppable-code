import 'package:flutter/foundation.dart';

abstract final class DemoMode {
  static final ValueNotifier<bool> enabled = ValueNotifier<bool>(false);

  static const int activationTapCount = 5;
}
