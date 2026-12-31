import 'package:mobile/data/protocol/generated/usage.dart';

String formatHeadlineValue(num value, TelemetryCardUnit unit) => switch (unit) {
  TelemetryCardUnit.currency => formatCurrency(value),
  TelemetryCardUnit.tokens => formatCompact(value),
  TelemetryCardUnit.count => formatCount(value),
};

String formatCurrency(num usd) => '\$${_group(usd, 2)}';

String formatCount(num value) => _group(value, 0);

String formatCompact(num value) {
  final abs = value.abs();
  if (abs >= 1e9) return '${_trimOne(value / 1e9)}B';
  if (abs >= 1e6) return '${_trimOne(value / 1e6)}M';
  if (abs >= 1e3) return '${_trimOne(value / 1e3)}K';
  return _group(value, 0);
}

String? formatTrend(num current, num? previous) {
  if (previous == null || previous == 0) return null;
  final rounded = (((current - previous) / previous) * 100).round();
  return '${rounded > 0 ? '+' : ''}$rounded%';
}

String formatDuration(num milliseconds) {
  final totalSeconds = (milliseconds / 1000).floor();
  if (totalSeconds < 60) return '${totalSeconds}s';
  final minutes = totalSeconds ~/ 60;
  final seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds == 0 ? '${minutes}m' : '${minutes}m ${seconds}s';
  }
  final hours = minutes ~/ 60;
  final remainderMinutes = minutes % 60;
  return remainderMinutes == 0 ? '${hours}h' : '${hours}h ${remainderMinutes}m';
}

String formatRelativeTime(String iso, {DateTime? now}) {
  final date = DateTime.tryParse(iso);
  if (date == null) return '';
  return formatRelativeDate(date, now: now);
}

String formatRelativeDate(DateTime date, {DateTime? now}) {
  final diff = (now ?? DateTime.now()).difference(date);
  if (diff.inSeconds < 60) return 'just now';
  if (diff.inMinutes < 60) return '${diff.inMinutes}m ago';
  if (diff.inHours < 24) return '${diff.inHours}h ago';
  return '${diff.inDays}d ago';
}

String formatPercent(num numerator, num denominator) {
  if (denominator == 0) return '—';
  return '${((numerator / denominator) * 100).round()}%';
}

const List<String> _shortMonths = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

String formatBucketTick(String iso, TelemetryTimeGranularity granularity) {
  final parsed = DateTime.tryParse(iso);
  if (parsed == null) return iso;
  final date = parsed.toUtc();
  final month = _shortMonths[date.month - 1];
  if (granularity == TelemetryTimeGranularity.hour) {
    final rawHour = date.hour % 12 == 0 ? 12 : date.hour % 12;
    final meridiem = date.hour < 12 ? 'AM' : 'PM';
    return '$month ${date.day}, $rawHour $meridiem';
  }
  return '$month ${date.day}';
}

String _trimOne(num value) {
  final fixed = value.toStringAsFixed(1);
  return fixed.endsWith('.0') ? fixed.substring(0, fixed.length - 2) : fixed;
}

String _group(num value, int decimals) {
  final fixed = value.toStringAsFixed(decimals);
  final dot = fixed.indexOf('.');
  final intPart = dot == -1 ? fixed : fixed.substring(0, dot);
  final fraction = dot == -1 ? '' : fixed.substring(dot);
  final negative = intPart.startsWith('-');
  final digits = negative ? intPart.substring(1) : intPart;
  final buffer = StringBuffer();
  for (var i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 == 0) buffer.write(',');
    buffer.write(digits[i]);
  }
  return '${negative ? '-' : ''}$buffer$fraction';
}
