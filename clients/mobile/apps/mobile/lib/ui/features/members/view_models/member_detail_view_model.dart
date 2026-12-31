import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/member_detail.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/repositories/member_detail_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class MemberDetailViewModel extends ChangeNotifier
    with DisposeSafeNotifier {
  MemberDetailViewModel({
    required this.repository,
    required this.member,
    required this.canViewStats,
  });

  final MemberDetailRepository repository;

  final OrganizationMember member;

  final bool canViewStats;

  bool _isLoading = false;
  MemberDetailData? _data;
  Object? _error;

  bool get isLoading => _isLoading;

  MemberDetailData? get data => _data;

  Object? get error => _error;

  String? get errorMessage => presentableErrorMessage(_error);

  Future<void> load() async {
    _isLoading = true;
    _error = null;
    notifyListenersSafe();
    try {
      _data = await repository.load(canViewStats: canViewStats);
    } catch (e) {
      _error = e;
      _data = null;
    } finally {
      _isLoading = false;
      notifyListenersSafe();
    }
  }
}
