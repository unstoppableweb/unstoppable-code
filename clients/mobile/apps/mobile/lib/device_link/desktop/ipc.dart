import '../protocol.dart';

abstract interface class DesktopIpc {
  Stream<Map<String, dynamic>> get events;

  Future<Object?> invoke(
    String channel, [
    List<Object?> args = const [],
    Duration? timeout,
  ]);
}

final class DesktopIpcRefusal extends DeviceLinkException {
  const DesktopIpcRefusal(super.message, {this.code});
  final String? code;
}

final class DesktopIpcNotSent extends DeviceLinkException {
  const DesktopIpcNotSent(super.message);
}
