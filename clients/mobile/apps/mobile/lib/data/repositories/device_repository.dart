import 'package:mobile/data/models/device_registration.dart';
import 'package:mobile/data/services/device_api_service.dart';

abstract interface class DeviceRepository {
  Future<void> register({
    required String token,
    required DevicePlatform platform,
  });

  Future<void> unregister({required String token});
}

final class MockDeviceRepository implements DeviceRepository {
  MockDeviceRepository({this.latency = const Duration(milliseconds: 400)});

  final Duration latency;

  final List<String> registeredTokens = [];

  final List<String> unregisteredTokens = [];

  @override
  Future<void> register({
    required String token,
    required DevicePlatform platform,
  }) async {
    await Future<void>.delayed(latency);
    registeredTokens.add(token);
  }

  @override
  Future<void> unregister({required String token}) async {
    await Future<void>.delayed(latency);
    unregisteredTokens.add(token);
  }
}

final class HttpDeviceRepository implements DeviceRepository {
  const HttpDeviceRepository({required this.service});

  final DeviceApiService service;

  @override
  Future<void> register({
    required String token,
    required DevicePlatform platform,
  }) => service.register(token: token, platform: platform);

  @override
  Future<void> unregister({required String token}) =>
      service.unregister(token: token);
}
