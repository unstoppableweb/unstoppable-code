import 'package:flutter/widgets.dart';

typedef PushDecisionResolver =
    Future<void Function(BuildContext context)?> Function({
      required String computerId,
      required String decisionId,
    });
