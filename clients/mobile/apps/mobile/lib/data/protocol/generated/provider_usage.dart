// dart format off
// GENERATED FILE. Do not edit by hand.
// Maintainer-generated API bindings; verify with the adjacent public digest manifest.

/// Parses a JSON list, skipping any element this build cannot decode.
///
/// These collections are `required` on their parent, so letting one bad
/// element throw would fail the entire response. Dropping the row degrades
/// a single table instead of blanking every surface that shares the payload.
List<T> _parseList<T>(dynamic json, T Function(dynamic) parse) {
  final out = <T>[];
  for (final e in json as List<dynamic>) {
    try {
      out.add(parse(e));
    } catch (_) {
      // Unparseable row: skip it rather than failing the whole response.
      continue;
    }
  }
  return List<T>.of(out, growable: false);
}

enum OpenCodeAccountMethod {
  key('key'),
  oauth('oauth'),
  external('external'),
  env('env'),
  ;

  const OpenCodeAccountMethod(this.wire);

  final String wire;

  static OpenCodeAccountMethod fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown OpenCodeAccountMethod: $wire'),
      );
}

enum RemoteControlProviderUsageAccountSource {
  live('live'),
  passive('passive'),
  ;

  const RemoteControlProviderUsageAccountSource(this.wire);

  final String wire;

  static RemoteControlProviderUsageAccountSource fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown RemoteControlProviderUsageAccountSource: $wire'),
      );
}

enum RemoteControlProviderUsageAccountStatus {
  active('active'),
  cooling('cooling'),
  error('error'),
  disabled('disabled'),
  refreshing('refreshing'),
  pending('pending'),
  ;

  const RemoteControlProviderUsageAccountStatus(this.wire);

  final String wire;

  static RemoteControlProviderUsageAccountStatus fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown RemoteControlProviderUsageAccountStatus: $wire'),
      );
}

enum RemoteControlProviderUsageAuthState {
  authenticated('authenticated'),
  unauthenticated('unauthenticated'),
  unknown('unknown'),
  error('error'),
  ;

  const RemoteControlProviderUsageAuthState(this.wire);

  final String wire;

  static RemoteControlProviderUsageAuthState fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown RemoteControlProviderUsageAuthState: $wire'),
      );
}

enum RemoteControlProviderUsageCreditUnit {
  usd('usd'),
  credits('credits'),
  ;

  const RemoteControlProviderUsageCreditUnit(this.wire);

  final String wire;

  static RemoteControlProviderUsageCreditUnit fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown RemoteControlProviderUsageCreditUnit: $wire'),
      );
}

enum RemoteControlProviderUsageErrorKind {
  auth('auth'),
  network('network'),
  service('service'),
  unsupported('unsupported'),
  unknown('unknown'),
  ;

  const RemoteControlProviderUsageErrorKind(this.wire);

  final String wire;

  static RemoteControlProviderUsageErrorKind fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown RemoteControlProviderUsageErrorKind: $wire'),
      );
}

enum RemoteControlProviderUsageProvider {
  claude('claude'),
  codex('codex'),
  copilot('copilot'),
  ;

  const RemoteControlProviderUsageProvider(this.wire);

  final String wire;

  static RemoteControlProviderUsageProvider fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown RemoteControlProviderUsageProvider: $wire'),
      );
}

enum RemoteControlProviderUsageRefreshProvider {
  claude('claude'),
  codex('codex'),
  copilot('copilot'),
  opencode('opencode'),
  ;

  const RemoteControlProviderUsageRefreshProvider(this.wire);

  final String wire;

  static RemoteControlProviderUsageRefreshProvider fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown RemoteControlProviderUsageRefreshProvider: $wire'),
      );
}

class AntigravityAccountSnapshot {
  const AntigravityAccountSnapshot({this.planLabel, required this.status, required this.updatedAt});

  final String? planLabel;
  final String status;
  final String updatedAt;

  factory AntigravityAccountSnapshot.fromJson(Map<String, dynamic> json) => AntigravityAccountSnapshot(
        planLabel: json['planLabel'] as String?,
        status: json['status'] as String,
        updatedAt: json['updatedAt'] as String,
      );
}

class OpenCodeAccount {
  const OpenCodeAccount({required this.label, required this.method, required this.needsSignIn, required this.selected, this.usage});

  final String label;
  final OpenCodeAccountMethod method;
  final bool needsSignIn;
  final bool selected;
  final OpenCodeAccountUsage? usage;

  factory OpenCodeAccount.fromJson(Map<String, dynamic> json) => OpenCodeAccount(
        label: json['label'] as String,
        method: OpenCodeAccountMethod.fromWire(json['method'] as String),
        needsSignIn: json['needsSignIn'] as bool,
        selected: json['selected'] as bool,
        usage: json['usage'] == null ? null : OpenCodeAccountUsage.fromJson(json['usage'] as Map<String, dynamic>),
      );
}

class OpenCodeAccountProvider {
  const OpenCodeAccountProvider({required this.accounts, required this.id, required this.name});

  final List<OpenCodeAccount> accounts;
  final String id;
  final String name;

  factory OpenCodeAccountProvider.fromJson(Map<String, dynamic> json) => OpenCodeAccountProvider(
        accounts: _parseList(json['accounts'], (e) => OpenCodeAccount.fromJson(e as Map<String, dynamic>)),
        id: json['id'] as String,
        name: json['name'] as String,
      );
}

class OpenCodeAccountSnapshot {
  const OpenCodeAccountSnapshot({required this.providers, required this.status, required this.updatedAt});

  final List<OpenCodeAccountProvider> providers;
  final String status;
  final String updatedAt;

  factory OpenCodeAccountSnapshot.fromJson(Map<String, dynamic> json) => OpenCodeAccountSnapshot(
        providers: _parseList(json['providers'], (e) => OpenCodeAccountProvider.fromJson(e as Map<String, dynamic>)),
        status: json['status'] as String,
        updatedAt: json['updatedAt'] as String,
      );
}

class OpenCodeAccountUsage {
  const OpenCodeAccountUsage({this.checkedAt, this.plan, required this.status, this.windows});

  final String? checkedAt;
  final String? plan;
  final String status;
  final List<OpenCodeUsageWindow>? windows;

  factory OpenCodeAccountUsage.fromJson(Map<String, dynamic> json) => OpenCodeAccountUsage(
        checkedAt: json['checkedAt'] as String?,
        plan: json['plan'] as String?,
        status: json['status'] as String,
        windows: json['windows'] == null ? null : _parseList(json['windows'], (e) => OpenCodeUsageWindow.fromJson(e as Map<String, dynamic>)),
      );
}

class OpenCodeUsageWindow {
  const OpenCodeUsageWindow({required this.id, required this.percent, required this.resetsAt});

  final String id;
  final num percent;
  final String resetsAt;

  factory OpenCodeUsageWindow.fromJson(Map<String, dynamic> json) => OpenCodeUsageWindow(
        id: json['id'] as String,
        percent: (json['percent'] as num?) ?? 0,
        resetsAt: json['resetsAt'] as String,
      );
}

class RemoteControlProviderUsageAccount {
  const RemoteControlProviderUsageAccount({this.availableAt, this.error, required this.id, this.label, this.lastUpdatedAt, this.planLabel, this.retryAt, this.signInRequired, required this.status, this.usageSource, required this.windows});

  final String? availableAt;
  final RemoteControlProviderUsageError? error;
  final String id;
  final String? label;
  final String? lastUpdatedAt;
  final String? planLabel;
  final String? retryAt;
  final bool? signInRequired;
  final RemoteControlProviderUsageAccountStatus status;
  final RemoteControlProviderUsageAccountSource? usageSource;
  final List<RemoteControlProviderUsageWindow> windows;

  factory RemoteControlProviderUsageAccount.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageAccount(
        availableAt: json['availableAt'] as String?,
        error: json['error'] == null ? null : RemoteControlProviderUsageError.fromJson(json['error'] as Map<String, dynamic>),
        id: json['id'] as String,
        label: json['label'] as String?,
        lastUpdatedAt: json['lastUpdatedAt'] as String?,
        planLabel: json['planLabel'] as String?,
        retryAt: json['retryAt'] as String?,
        signInRequired: json['signInRequired'] as bool?,
        status: RemoteControlProviderUsageAccountStatus.fromWire(json['status'] as String),
        usageSource: json['usageSource'] == null ? null : RemoteControlProviderUsageAccountSource.fromWire(json['usageSource'] as String),
        windows: _parseList(json['windows'], (e) => RemoteControlProviderUsageWindow.fromJson(e as Map<String, dynamic>)),
      );
}

class RemoteControlProviderUsageCredits {
  const RemoteControlProviderUsageCredits({this.remaining, this.spent, this.total, required this.unit});

  final num? remaining;
  final num? spent;
  final num? total;
  final RemoteControlProviderUsageCreditUnit unit;

  factory RemoteControlProviderUsageCredits.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageCredits(
        remaining: json['remaining'] as num?,
        spent: json['spent'] as num?,
        total: json['total'] as num?,
        unit: RemoteControlProviderUsageCreditUnit.fromWire(json['unit'] as String),
      );
}

class RemoteControlProviderUsageEntry {
  const RemoteControlProviderUsageEntry({this.accountEmail, this.accountLabel, this.accounts, required this.authState, this.error, this.lastUpdatedAt, this.planLabel, required this.provider, required this.windows});

  final String? accountEmail;
  final String? accountLabel;
  final List<RemoteControlProviderUsageAccount>? accounts;
  final RemoteControlProviderUsageAuthState authState;
  final RemoteControlProviderUsageError? error;
  final String? lastUpdatedAt;
  final String? planLabel;
  final RemoteControlProviderUsageProvider provider;
  final List<RemoteControlProviderUsageWindow> windows;

  factory RemoteControlProviderUsageEntry.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageEntry(
        accountEmail: json['accountEmail'] as String?,
        accountLabel: json['accountLabel'] as String?,
        accounts: json['accounts'] == null ? null : _parseList(json['accounts'], (e) => RemoteControlProviderUsageAccount.fromJson(e as Map<String, dynamic>)),
        authState: RemoteControlProviderUsageAuthState.fromWire(json['authState'] as String),
        error: json['error'] == null ? null : RemoteControlProviderUsageError.fromJson(json['error'] as Map<String, dynamic>),
        lastUpdatedAt: json['lastUpdatedAt'] as String?,
        planLabel: json['planLabel'] as String?,
        provider: RemoteControlProviderUsageProvider.fromWire(json['provider'] as String),
        windows: _parseList(json['windows'], (e) => RemoteControlProviderUsageWindow.fromJson(e as Map<String, dynamic>)),
      );
}

class RemoteControlProviderUsageError {
  const RemoteControlProviderUsageError({required this.kind, required this.message});

  final RemoteControlProviderUsageErrorKind kind;
  final String message;

  factory RemoteControlProviderUsageError.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageError(
        kind: RemoteControlProviderUsageErrorKind.fromWire(json['kind'] as String),
        message: json['message'] as String,
      );
}

class RemoteControlProviderUsageProjection {
  const RemoteControlProviderUsageProjection({this.antigravityAccount, this.openCodeAccounts, required this.providers, required this.updatedAt});

  final AntigravityAccountSnapshot? antigravityAccount;
  final OpenCodeAccountSnapshot? openCodeAccounts;
  final List<RemoteControlProviderUsageEntry> providers;
  final String updatedAt;

  factory RemoteControlProviderUsageProjection.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageProjection(
        antigravityAccount: json['antigravityAccount'] == null ? null : AntigravityAccountSnapshot.fromJson(json['antigravityAccount'] as Map<String, dynamic>),
        openCodeAccounts: json['openCodeAccounts'] == null ? null : OpenCodeAccountSnapshot.fromJson(json['openCodeAccounts'] as Map<String, dynamic>),
        providers: _parseList(json['providers'], (e) => RemoteControlProviderUsageEntry.fromJson(e as Map<String, dynamic>)),
        updatedAt: json['updatedAt'] as String,
      );
}

class RemoteControlProviderUsageSpend {
  const RemoteControlProviderUsageSpend({this.currency, this.isEnabled, this.limit, this.used});

  final String? currency;
  final bool? isEnabled;
  final num? limit;
  final num? used;

  factory RemoteControlProviderUsageSpend.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageSpend(
        currency: json['currency'] as String?,
        isEnabled: json['isEnabled'] as bool?,
        limit: json['limit'] as num?,
        used: json['used'] as num?,
      );
}

class RemoteControlProviderUsageWindow {
  const RemoteControlProviderUsageWindow({this.credits, required this.id, required this.label, this.resetsAt, this.spend, this.unlimited, this.usedPercent, this.windowDurationMs});

  final RemoteControlProviderUsageCredits? credits;
  final String id;
  final String label;
  final String? resetsAt;
  final RemoteControlProviderUsageSpend? spend;
  final bool? unlimited;
  final num? usedPercent;
  final num? windowDurationMs;

  factory RemoteControlProviderUsageWindow.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageWindow(
        credits: json['credits'] == null ? null : RemoteControlProviderUsageCredits.fromJson(json['credits'] as Map<String, dynamic>),
        id: json['id'] as String,
        label: json['label'] as String,
        resetsAt: json['resetsAt'] as String?,
        spend: json['spend'] == null ? null : RemoteControlProviderUsageSpend.fromJson(json['spend'] as Map<String, dynamic>),
        unlimited: json['unlimited'] as bool?,
        usedPercent: json['usedPercent'] as num?,
        windowDurationMs: json['windowDurationMs'] as num?,
      );
}

class RemoteControlProviderUsageRefreshPayload {
  const RemoteControlProviderUsageRefreshPayload({required this.provider});

  final RemoteControlProviderUsageRefreshProvider provider;

  factory RemoteControlProviderUsageRefreshPayload.fromJson(Map<String, dynamic> json) => RemoteControlProviderUsageRefreshPayload(
        provider: RemoteControlProviderUsageRefreshProvider.fromWire(json['provider'] as String),
      );
}
