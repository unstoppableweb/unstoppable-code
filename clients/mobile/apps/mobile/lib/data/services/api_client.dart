import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:mobile/data/protocol/generated/organization.dart';

const int _maxReadRetries = 2;
const Duration _initialReadRetryDelay = Duration(milliseconds: 250);

Duration _readRetryDelay(int retryIndex) =>
    _initialReadRetryDelay * (1 << retryIndex);

bool _isTransientStatus(int statusCode) =>
    statusCode == 408 ||
    statusCode == 429 ||
    statusCode == 500 ||
    statusCode == 502 ||
    statusCode == 503 ||
    statusCode == 504;

bool _isTransientTransportError(Object error) =>
    (error is http.ClientException && error is! http.RequestAbortedException) ||
    error is TimeoutException;

const String clientSurfaceHeader = 'x-canopy-client';
const String clientSurfaceVersionHeader = 'x-canopy-client-version';
const String mobileClientSurface = 'mobile';

final RegExp _clientVersionPattern = RegExp(r'^[0-9A-Za-z.+-]{1,32}$');

final class ApiException implements Exception {
  const ApiException({
    required this.statusCode,
    required this.body,
    this.headers = const {},
  });

  final int statusCode;
  final String body;
  final Map<String, String> headers;

  @override
  String toString() => 'ApiException($statusCode): $body';
}

String? apiErrorMessage(ApiException exception) {
  try {
    final decoded = jsonDecode(exception.body);
    if (decoded is Map<String, dynamic>) {
      final error = decoded['error'];
      if (error is String && error.isNotEmpty) return error;
    }
  } catch (_) {}
  return null;
}

OrgTeamsLapsedError? orgTeamsLapse(ApiException exception) {
  if (exception.statusCode != 403) return null;
  try {
    final decoded = jsonDecode(exception.body);
    if (decoded is! Map<String, dynamic>) return null;
    if (decoded['code'] != 'org_teams_lapsed') return null;
    if (decoded['error'] is! String) return null;
    return OrgTeamsLapsedError.fromJson(decoded);
  } catch (_) {
    return null;
  }
}

OrgTeamsLapsedError? errorOrgTeamsLapse(Object? error) =>
    error is ApiException ? orgTeamsLapse(error) : null;

String? presentableErrorMessage(Object? error) {
  if (error is! ApiException) return null;
  if (error.statusCode < 400 || error.statusCode >= 500) return null;
  return apiErrorMessage(error);
}

final class ApiClient {
  ApiClient({
    required String baseUrl,
    Map<String, String> defaultHeaders = const {},
    this.tokenProvider,
    this.twoFactorProofProvider,
    this.clientVersionProvider,
    http.Client? httpClient,
  }) : baseUrlProvider = (() => baseUrl),
       _defaultHeaders = Map.unmodifiable(defaultHeaders),
       _client = httpClient ?? http.Client();

  ApiClient.withBaseUrlProvider({
    required this.baseUrlProvider,
    Map<String, String> defaultHeaders = const {},
    this.tokenProvider,
    this.twoFactorProofProvider,
    this.clientVersionProvider,
    http.Client? httpClient,
  }) : _defaultHeaders = Map.unmodifiable(defaultHeaders),
       _client = httpClient ?? http.Client();

  final String Function() baseUrlProvider;
  String get baseUrl => baseUrlProvider();
  final Map<String, String> _defaultHeaders;
  final String? Function()? tokenProvider;

  final String? Function()? twoFactorProofProvider;

  final String? Function()? clientVersionProvider;
  final http.Client _client;

  ApiClient withHttpClient(http.Client httpClient) =>
      ApiClient.withBaseUrlProvider(
        baseUrlProvider: baseUrlProvider,
        defaultHeaders: _defaultHeaders,
        tokenProvider: tokenProvider,
        twoFactorProofProvider: twoFactorProofProvider,
        clientVersionProvider: clientVersionProvider,
        httpClient: httpClient,
      );

  Future<Map<String, dynamic>> getJson(
    String path, {
    Map<String, String>? query,
    bool retryTransient = true,
    Future<void>? abort,
    Duration? maxRetryAfter,
  }) async {
    return getDecoded(
      path,
      query: query,
      retryTransient: retryTransient,
      abort: abort,
      maxRetryAfter: maxRetryAfter,
      decode: _decode,
    );
  }

  Future<T> getDecoded<T>(
    String path, {
    Map<String, String>? query,
    bool retryTransient = true,
    Future<void>? abort,
    Duration? maxRetryAfter,
    required FutureOr<T> Function(http.Response response) decode,
  }) async {
    final uri = Uri.parse('$baseUrl$path').replace(queryParameters: query);
    final response = await _readWithRetry(
      abort == null
          ? () => _client.get(uri, headers: _headers())
          : _abortableGet(uri, abort),
      retryTransient: retryTransient,
      maxRetryAfter: maxRetryAfter,
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _apiException(response);
    }
    return decode(response);
  }

  Future<Map<String, dynamic>?> getNullableJson(
    String path, {
    bool retryTransient = true,
  }) async {
    final uri = Uri.parse('$baseUrl$path');
    final response = await _readWithRetry(
      () => _client.get(uri, headers: _headers()),
      retryTransient: retryTransient,
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _apiException(response);
    }
    final decoded = jsonDecode(response.body);
    if (decoded == null) return null;
    if (decoded is! Map<String, dynamic>) {
      throw const FormatException('Expected a JSON object or null');
    }
    return decoded;
  }

  Future<List<dynamic>> getJsonList(
    String path, {
    Map<String, String>? query,
    bool retryTransient = true,
  }) async {
    final uri = Uri.parse('$baseUrl$path').replace(queryParameters: query);
    final response = await _readWithRetry(
      () => _client.get(uri, headers: _headers()),
      retryTransient: retryTransient,
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _apiException(response);
    }
    if (response.body.isEmpty) return const [];
    final decoded = jsonDecode(response.body);
    return decoded is List ? decoded : const [];
  }

  Future<Map<String, dynamic>> postJson(String path, {Object? body}) async {
    final uri = Uri.parse('$baseUrl$path');
    final response = await _client.post(
      uri,
      headers: _headers(const {'Content-Type': 'application/json'}),
      body: body == null ? null : jsonEncode(body),
    );
    return _decode(response);
  }

  Future<Map<String, dynamic>> postBytes(
    String path, {
    required Uint8List bytes,
    required String contentType,
    Map<String, String>? query,
  }) async {
    final uri = Uri.parse('$baseUrl$path').replace(queryParameters: query);
    final response = await _client.post(
      uri,
      headers: _headers({'Content-Type': contentType}),
      body: bytes,
    );
    return _decode(response);
  }

  Future<Map<String, dynamic>> patchJson(String path, {Object? body}) async {
    final uri = Uri.parse('$baseUrl$path');
    final response = await _client.patch(
      uri,
      headers: _headers(const {'Content-Type': 'application/json'}),
      body: body == null ? null : jsonEncode(body),
    );
    return _decode(response);
  }

  Future<Map<String, dynamic>> putJson(String path, {Object? body}) async {
    final uri = Uri.parse('$baseUrl$path');
    final response = await _client.put(
      uri,
      headers: _headers(const {'Content-Type': 'application/json'}),
      body: body == null ? null : jsonEncode(body),
    );
    return _decode(response);
  }

  Future<void> delete(String path, {Object? body}) async {
    final uri = Uri.parse('$baseUrl$path');
    final response = await _client.delete(
      uri,
      headers: body == null
          ? _headers()
          : _headers(const {'Content-Type': 'application/json'}),
      body: body == null ? null : jsonEncode(body),
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _apiException(response);
    }
  }

  Future<Map<String, dynamic>> deleteJson(String path) async {
    final uri = Uri.parse('$baseUrl$path');
    final response = await _client.delete(uri, headers: _headers());
    return _decode(response);
  }

  Future<void> deleteJsonWithBody(String path, {Object? body}) async {
    final uri = Uri.parse('$baseUrl$path');
    final response = await _client.delete(
      uri,
      headers: _headers(const {'Content-Type': 'application/json'}),
      body: body == null ? null : jsonEncode(body),
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _apiException(response);
    }
  }

  Map<String, String> buildHeaders([Map<String, String>? extra]) =>
      _headers(extra);

  Map<String, String> _headers([Map<String, String>? extra]) {
    final token = tokenProvider?.call();
    final proof = twoFactorProofProvider?.call();
    final version = clientVersionProvider?.call();
    return {
      ..._defaultHeaders,
      clientSurfaceHeader: mobileClientSurface,
      if (version != null && _clientVersionPattern.hasMatch(version))
        clientSurfaceVersionHeader: version,
      if (token != null && token.isNotEmpty) 'Authorization': 'Bearer $token',
      if (proof != null && proof.isNotEmpty) 'x-two-factor-verified': proof,
      ...?extra,
    };
  }

  Future<http.Response> Function() _abortableGet(Uri uri, Future<void> abort) {
    final headers = _headers();
    var aborted = false;
    unawaited(abort.then((_) => aborted = true));
    return () async {
      if (aborted) throw http.RequestAbortedException(uri);
      final request = http.AbortableRequest('GET', uri, abortTrigger: abort)
        ..headers.addAll(headers);
      return http.Response.fromStream(await _client.send(request));
    };
  }

  Future<http.Response> _readWithRetry(
    Future<http.Response> Function() request, {
    required bool retryTransient,
    Duration? maxRetryAfter,
  }) async {
    for (var retryIndex = 0; ; retryIndex++) {
      var delay = _readRetryDelay(retryIndex);
      try {
        final response = await request();
        if (!retryTransient ||
            retryIndex >= _maxReadRetries ||
            !_isTransientStatus(response.statusCode)) {
          return response;
        }
        final asked = Duration(
          seconds: int.tryParse(response.headers['retry-after'] ?? '') ?? 0,
        );
        if (maxRetryAfter != null) {
          if (asked > maxRetryAfter) return response;
          if (asked > delay) delay = asked;
        }
      } catch (error) {
        if (!retryTransient ||
            retryIndex >= _maxReadRetries ||
            !_isTransientTransportError(error)) {
          rethrow;
        }
      }
      await Future<void>.delayed(delay);
    }
  }

  Map<String, dynamic> _decode(http.Response response) {
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _apiException(response);
    }
    if (response.body.isEmpty) return const <String, dynamic>{};
    final decoded = jsonDecode(response.body);
    return decoded is Map<String, dynamic>
        ? decoded
        : const <String, dynamic>{};
  }

  ApiException _apiException(http.Response response) => ApiException(
    statusCode: response.statusCode,
    body: response.body,
    headers: Map.unmodifiable(response.headers),
  );
}
