import 'package:flutter/services.dart';

const decisionAlertsChannel = OptionalMethodChannel(
  'com.unstoppabledomains.canopy/decision_alerts',
);

Future<void> keepDeliveredDecisionAlerts({
  required String computerId,
  required List<String> waiting,
}) => decisionAlertsChannel.invokeMethod<void>('keepOnly', {
  'computerId': computerId,
  'waiting': waiting,
});
