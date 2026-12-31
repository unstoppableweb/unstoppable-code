library;

import 'package:flutter/foundation.dart';
import 'package:mobile/data/protocol/generated/provider_usage.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/features/account/view_models/opencode_usage_policy.dart';

const double kUsageWarningPercent = 80;
const double kUsageCriticalPercent = 98;

enum UsageTone { normal, warning, critical }

UsageTone usageToneFor(num usedPercent) {
  if (usedPercent >= kUsageCriticalPercent) return UsageTone.critical;
  if (usedPercent >= kUsageWarningPercent) return UsageTone.warning;
  return UsageTone.normal;
}

const List<RemoteControlProviderUsageProvider> kUsageProviderOrder = [
  RemoteControlProviderUsageProvider.claude,
  RemoteControlProviderUsageProvider.codex,
];

List<RemoteControlProviderUsageProvider> usageProviders(
  RemoteControlProviderUsageProjection? projection,
) => [
  ...kUsageProviderOrder,
  if (usageEntryFor(projection, RemoteControlProviderUsageProvider.copilot) !=
      null)
    RemoteControlProviderUsageProvider.copilot,
];

String usageProviderName(RemoteControlProviderUsageProvider provider) =>
    switch (provider) {
      RemoteControlProviderUsageProvider.claude => 'Claude',
      RemoteControlProviderUsageProvider.codex => 'Codex',
      RemoteControlProviderUsageProvider.copilot => 'Copilot',
    };

RemoteControlProviderUsageEntry? usageEntryFor(
  RemoteControlProviderUsageProjection? projection,
  RemoteControlProviderUsageProvider provider,
) {
  if (projection == null) return null;
  for (final entry in projection.providers) {
    if (entry.provider == provider) return entry;
  }
  return null;
}

RemoteControlProviderUsageWindow? mostUsedWindow(
  RemoteControlProviderUsageEntry entry,
) {
  RemoteControlProviderUsageWindow? best;
  for (final window in entry.windows) {
    final percent = window.usedPercent;
    if (window.unlimited == true || percent == null || !percent.isFinite) {
      continue;
    }
    if (best == null || percent > best.usedPercent!) best = window;
  }
  return best;
}

@immutable
final class UsageSummaryLine {
  const UsageSummaryLine({
    required this.provider,
    this.usedPercent,
    this.windowLabel,
    this.unlimited = false,
  });

  final RemoteControlProviderUsageProvider provider;

  final num? usedPercent;
  final String? windowLabel;
  final bool unlimited;

  String get valueLabel {
    final percent = usedPercent;
    if (unlimited) return 'Unlimited';
    if (percent == null) return 'Usage unavailable';
    final label = windowLabel;
    final value = '${percent.round()}%';
    return label == null || label.isEmpty ? value : '$value · $label';
  }

  @override
  bool operator ==(Object other) =>
      other is UsageSummaryLine &&
      other.provider == provider &&
      other.usedPercent == usedPercent &&
      other.windowLabel == windowLabel &&
      other.unlimited == unlimited;

  @override
  int get hashCode =>
      Object.hash(provider, usedPercent, windowLabel, unlimited);
}

List<UsageSummaryLine>? usageSummaryLines({
  required bool desktopAvailable,
  required RemoteControlProviderUsageProjection? projection,
}) {
  if (!desktopAvailable || projection == null) return null;
  final lines = [
    for (final provider in usageProviders(projection))
      if (usageEntryFor(projection, provider) case final entry?
          when entry.authState ==
                  RemoteControlProviderUsageAuthState.authenticated ||
              entry.authState == RemoteControlProviderUsageAuthState.error)
        _lineFor(entry),
  ];
  return lines.isEmpty && projection.openCodeAccounts == null
      ? null
      : List.unmodifiable(lines);
}

UsageSummaryLine _lineFor(RemoteControlProviderUsageEntry entry) {
  final window = mostUsedWindow(entry);
  return UsageSummaryLine(
    provider: entry.provider,
    usedPercent: window?.usedPercent,
    windowLabel: window?.label,
    unlimited:
        entry.windows.isNotEmpty &&
        entry.windows.every((window) => window.unlimited == true),
  );
}

DateTime? usageResetAt(RemoteControlProviderUsageWindow window) {
  final raw = window.resetsAt;
  return raw == null ? null : DateTime.tryParse(raw);
}

bool isUsageResetPassed(RemoteControlProviderUsageWindow window, DateTime now) {
  final resetAt = usageResetAt(window);
  return resetAt != null && !resetAt.isAfter(now);
}

DateTime? nextUsageResetAfter(
  RemoteControlProviderUsageProjection? projection,
  DateTime now,
) {
  DateTime? next;
  final windows = [
    for (final entry
        in projection?.providers ?? <RemoteControlProviderUsageEntry>[])
      ...entry.windows,
    for (final provider
        in projection?.openCodeAccounts?.providers ??
            <OpenCodeAccountProvider>[])
      for (final account in provider.accounts)
        ...openCodeUsageWindows(account.usage),
  ];
  for (final window in windows) {
    final resetAt = usageResetAt(window);
    if (resetAt == null || !resetAt.isAfter(now)) continue;
    if (next == null || resetAt.isBefore(next)) next = resetAt;
  }
  return next;
}

String formatUsedPercent(num usedPercent) =>
    '${usedPercent.toStringAsFixed(1)}%';

double usageBarFraction(num usedPercent) =>
    (usedPercent / 100).clamp(0, 1).toDouble();

List<String> usageCreditLines(RemoteControlProviderUsageCredits? credits) {
  if (credits == null) return const [];
  final usd = credits.unit == RemoteControlProviderUsageCreditUnit.usd;
  String amount(num value) =>
      usd ? formatCurrency(value) : '${formatCount(value)} credits';
  final spent = credits.spent;
  final total = credits.total;
  final remaining = credits.remaining;
  return [
    if (spent != null)
      total == null
          ? 'Spent ${amount(spent)}'
          : 'Spent ${amount(spent)} of ${amount(total)}',
    if (remaining != null) '${amount(remaining)} remaining',
  ];
}
