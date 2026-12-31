import 'dart:async';

import 'account_model.dart';

Future<bool> untilAccount(
  ComputerAccountModel account,
  bool Function() ready,
  Future<void> expired,
) async {
  if (ready()) return true;
  final done = Completer<bool>();
  void check() {
    if (!done.isCompleted && ready()) done.complete(true);
  }

  account.addListener(check);
  try {
    return await Future.any([done.future, expired.then((_) => false)]);
  } finally {
    account.removeListener(check);
  }
}
