import 'package:in_app_review/in_app_review.dart';

enum StoreReviewRequestResult { requested, unavailable }

abstract interface class StoreReviewLauncher {
  Future<StoreReviewRequestResult> request();
}

final class InAppReviewLauncher implements StoreReviewLauncher {
  InAppReviewLauncher({
    Future<bool> Function()? isAvailable,
    Future<void> Function()? requestReview,
  }) : _isAvailable = isAvailable ?? InAppReview.instance.isAvailable,
       _requestReview = requestReview ?? InAppReview.instance.requestReview;

  final Future<bool> Function() _isAvailable;
  final Future<void> Function() _requestReview;

  @override
  Future<StoreReviewRequestResult> request() async {
    try {
      if (!await _isAvailable()) return StoreReviewRequestResult.unavailable;
      await _requestReview();
      return StoreReviewRequestResult.requested;
    } catch (_) {
      return StoreReviewRequestResult.unavailable;
    }
  }
}
