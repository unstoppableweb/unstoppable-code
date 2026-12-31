enum DevicePlatform {
  ios,
  android;

  String get wire => this == DevicePlatform.ios ? 'IOS' : 'ANDROID';
}
