class NotificationPreferences {
  const NotificationPreferences({required this.pushEnabled});

  final bool pushEnabled;

  factory NotificationPreferences.fromJson(Map<String, dynamic> json) {
    final pushEnabled = json['pushEnabled'];
    return NotificationPreferences(
      pushEnabled: pushEnabled is bool ? pushEnabled : true,
    );
  }
}
