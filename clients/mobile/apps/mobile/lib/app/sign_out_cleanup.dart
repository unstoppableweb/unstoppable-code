import 'package:mobile/app/computer_connect_transport.dart';

Future<void> cleanUpBeforeSignOut({
  required String? token,
  required ComputerConnectTransport? transport,
  required Future<void> Function() unregisterPush,
}) async {
  try {
    await transport?.signOut(token);
  } finally {
    await unregisterPush();
  }
}

Future<void> cleanUpBeforeSignInAgain({
  required String? token,
  required ComputerConnectTransport? transport,
  required Future<void> Function() unregisterPush,
}) => Future.wait([?transport?.signOut(token), unregisterPush()]);
