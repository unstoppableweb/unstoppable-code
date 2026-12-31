final class AuthUser {
  const AuthUser({
    required this.id,
    required this.email,
    required this.emailVerified,
    required this.name,
    required this.image,
    required this.role,
    required this.status,
    required this.twoFactorEnabled,
    required this.createdAt,
    required this.updatedAt,
    this.isAnonymous = false,
  });

  final String id;
  final String email;
  final bool emailVerified;
  final String name;
  final String? image;

  final String role;

  final String status;

  final bool twoFactorEnabled;

  final String createdAt;
  final String updatedAt;

  final bool isAnonymous;

  factory AuthUser.fromJson(Map<String, dynamic> json) => AuthUser(
    id: json['id'] as String,
    email: json['email'] as String? ?? '',
    emailVerified: json['emailVerified'] as bool? ?? false,
    name: json['name'] as String? ?? '',
    image: json['image'] as String?,
    role: json['role'] as String? ?? 'DEVELOPER',
    status: json['status'] as String? ?? 'PENDING',
    twoFactorEnabled: json['twoFactorEnabled'] as bool? ?? false,
    createdAt: json['createdAt'] as String? ?? '',
    updatedAt: json['updatedAt'] as String? ?? '',
    isAnonymous: json['isAnonymous'] as bool? ?? false,
  );
}
