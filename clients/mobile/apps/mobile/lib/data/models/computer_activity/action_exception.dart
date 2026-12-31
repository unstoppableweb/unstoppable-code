class RemoteControlException implements Exception {
  const RemoteControlException(this.message);

  final String message;

  @override
  String toString() => 'RemoteControlException: $message';
}
