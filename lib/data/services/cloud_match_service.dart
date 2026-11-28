import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

class CloudUser {
  const CloudUser({
    required this.token,
    required this.username,
    required this.nickname,
    this.role = 'user',
    this.email = '',
    this.emailVerified = false,
  });

  final String token;
  final String username;
  final String nickname;
  final String role;
  final String email;
  final bool emailVerified;

  bool get isAdmin => role == 'admin';
}

class CloudRoomSummary {
  const CloudRoomSummary({
    required this.code,
    required this.title,
    required this.host,
    this.roomMode = 'classic',
    this.hostOnlyDraw = false,
    required this.playerCount,
    required this.maxPlayers,
    required this.rounds,
    required this.drawSeconds,
    required this.category,
    this.hasPassword = false,
  });

  final String code;
  final String title;
  final String host;
  final String roomMode;
  final bool hostOnlyDraw;
  final int playerCount;
  final int maxPlayers;
  final int rounds;
  final int drawSeconds;
  final String category;
  final bool hasPassword;

  factory CloudRoomSummary.fromJson(Map<String, dynamic> json) {
    return CloudRoomSummary(
      code: (json['code'] as String?) ?? '',
      title: (json['title'] as String?) ?? '画室',
      host: (json['host'] as String?) ?? '',
      roomMode: (json['roomMode'] as String?) ?? 'classic',
      hostOnlyDraw: (json['hostOnlyDraw'] as bool?) ?? false,
      playerCount: (json['playerCount'] as num?)?.toInt() ?? 0,
      maxPlayers: (json['maxPlayers'] as num?)?.toInt() ?? 8,
      rounds: (json['rounds'] as num?)?.toInt() ?? 2,
      drawSeconds: (json['drawSeconds'] as num?)?.toInt() ?? 75,
      category: (json['category'] as String?) ?? '全部',
      hasPassword: (json['hasPassword'] as bool?) ?? false,
    );
  }
}

class CloudReviewItem {
  const CloudReviewItem({
    required this.id,
    required this.mode,
    required this.word,
    required this.author,
    required this.roomCode,
    required this.strokesJson,
    required this.featured,
    required this.createdAt,
  });

  final int id;
  final String mode;
  final String word;
  final String author;
  final String roomCode;
  final String strokesJson;
  final bool featured;
  final int createdAt;

  factory CloudReviewItem.fromJson(Map<String, dynamic> json) {
    return CloudReviewItem(
      id: (json['id'] as num?)?.toInt() ?? 0,
      mode: (json['mode'] as String?) ?? 'solo',
      word: (json['word'] as String?) ?? '作品',
      author: (json['author'] as String?) ?? '小画家',
      roomCode: (json['roomCode'] as String?) ?? '',
      strokesJson: (json['strokesJson'] as String?) ?? '[]',
      featured: (json['featured'] as bool?) ?? false,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
    );
  }
}

class CloudHomeFeed {
  const CloudHomeFeed({
    this.notice = '',
    this.showPublicRooms = true,
    this.showFeaturedArt = true,
    this.rooms = const [],
    this.featuredArtworks = const [],
  });

  final String notice;
  final bool showPublicRooms;
  final bool showFeaturedArt;
  final List<CloudRoomSummary> rooms;
  final List<CloudReviewItem> featuredArtworks;
}

/// 云端 Host 客户端：支持账号注册/登录、云端房间列表/开房及 WebSocket 实时对局同步。
class CloudMatchService {
  CloudMatchService({String? initialServerUrl})
      : serverUrl = initialServerUrl ?? _defaultBaseUrl();

  static String _defaultBaseUrl() {
    if (kIsWeb) {
      final base = Uri.base;
      if (base.hasAuthority && base.host.isNotEmpty) {
        final portPart = base.hasPort ? ':${base.port}' : '';
        return '${base.scheme}://${base.host}$portPart';
      }
    }
    return 'http://127.0.0.1:8080';
  }

  String serverUrl;
  CloudUser? currentUser;
  String? currentRoomCode;
  bool isHost = false;

  WebSocketChannel? _channel;
  StreamSubscription<dynamic>? _wsSub;
  final _messageController = StreamController<Map<String, dynamic>>.broadcast();
  Stream<Map<String, dynamic>> get messages => _messageController.stream;

  bool get isLoggedIn => currentUser != null;
  bool get isConnected => _channel != null;

  Uri _apiUri(String path, [Map<String, String>? query]) {
    final base = Uri.parse(serverUrl.trim());
    return base.replace(path: path, queryParameters: query);
  }

  Uri _wsUri(String roomCode, String token, {String password = ''}) {
    final base = Uri.parse(serverUrl.trim());
    final scheme = base.scheme == 'https' ? 'wss' : 'ws';
    return base.replace(
      scheme: scheme,
      path: '/ws',
      queryParameters: {
        'room': roomCode,
        'token': token,
        if (password.isNotEmpty) 'password': password,
      },
    );
  }

  Future<CloudUser?> restoreSession(String token) async {
    if (token.trim().isEmpty) return null;
    try {
      final res = await http.get(
        _apiUri('/api/auth/me'),
        headers: {'Authorization': 'Bearer ${token.trim()}'},
      );
      if (res.statusCode != 200) return null;
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      final user = CloudUser(
        token: token.trim(),
        username: data['username'] as String,
        nickname: data['nickname'] as String,
        role: (data['role'] as String?) ?? 'user',
      );
      currentUser = user;
      return user;
    } catch (_) {
      return null;
    }
  }

  Future<bool> needsAdminSetup() async {
    try {
      final res = await http.get(_apiUri('/api/auth/setup-status'));
      if (res.statusCode != 200) return false;
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      return (data['needsAdminSetup'] as bool?) ?? false;
    } catch (_) {
      return false;
    }
  }

  Future<CloudUser> setupAdmin({
    required String username,
    required String password,
    required String nickname,
  }) async {
    final res = await http.post(
      _apiUri('/api/auth/setup-admin'),
      headers: {'Content-Type': 'application/json'},
      body: jsonEncode({
        'username': username,
        'password': password,
        'nickname': nickname,
      }),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) {
      throw Exception(data['error'] ?? '初始化管理员失败');
    }
    final user = CloudUser(
      token: data['token'] as String,
      username: data['username'] as String,
      nickname: data['nickname'] as String,
      role: (data['role'] as String?) ?? 'admin',
    );
    currentUser = user;
    return user;
  }

  Future<CloudUser> loginAsGuest({String nickname = ''}) async {
    final res = await http.post(
      _apiUri('/api/auth/guest'),
      headers: {'Content-Type': 'application/json'},
      body: jsonEncode({'nickname': nickname}),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) {
      throw Exception(data['error'] ?? '游客登录失败');
    }
    final user = CloudUser(
      token: data['token'] as String,
      username: data['username'] as String,
      nickname: data['nickname'] as String,
      role: (data['role'] as String?) ?? 'guest',
    );
    currentUser = user;
    return user;
  }

  Future<CloudUser> register({
    required String username,
    required String password,
    required String nickname,
  }) async {
    final res = await http.post(
      _apiUri('/api/auth/register'),
      headers: {'Content-Type': 'application/json'},
      body: jsonEncode({
        'username': username,
        'password': password,
        'nickname': nickname,
      }),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) {
      throw Exception(data['error'] ?? '注册失败');
    }
    final user = CloudUser(
      token: data['token'] as String,
      username: data['username'] as String,
      nickname: data['nickname'] as String,
      role: (data['role'] as String?) ?? 'user',
    );
    currentUser = user;
    return user;
  }

  Future<CloudUser> login({
    required String username,
    required String password,
  }) async {
    final res = await http.post(
      _apiUri('/api/auth/login'),
      headers: {'Content-Type': 'application/json'},
      body: jsonEncode({'username': username, 'password': password}),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) {
      throw Exception(data['error'] ?? '登录失败');
    }
    final user = CloudUser(
      token: data['token'] as String,
      username: data['username'] as String,
      nickname: data['nickname'] as String,
      role: (data['role'] as String?) ?? 'user',
    );
    currentUser = user;
    return user;
  }

  void logout() {
    disconnect();
    currentUser = null;
  }

  Future<List<CloudRoomSummary>> listRooms() async {
    final res = await http.get(_apiUri('/api/rooms'));
    if (res.statusCode != 200) return const [];
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    final raw = (data['rooms'] as List?) ?? const [];
    return raw
        .whereType<Map<String, dynamic>>()
        .map(CloudRoomSummary.fromJson)
        .toList();
  }

  String? currentRoomPassword;
  String currentRoomMode = 'classic';
  bool currentHostOnlyDraw = false;

  Future<CloudRoomSummary> createAndJoinRoom({
    required String title,
    required int maxPlayers,
    required int rounds,
    required int drawSeconds,
    required String category,
    String roomMode = 'classic',
    bool hostOnlyDraw = false,
    String password = '',
  }) async {
    final user = currentUser;
    if (user == null) {
      throw Exception('请先登录账号');
    }
    final res = await http.post(
      _apiUri('/api/rooms'),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ${user.token}',
      },
      body: jsonEncode({
        'title': title,
        'roomMode': roomMode,
        'hostOnlyDraw': hostOnlyDraw,
        'password': password,
        'maxPlayers': maxPlayers,
        'rounds': rounds,
        'drawSeconds': drawSeconds,
        'category': category,
      }),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) {
      throw Exception(data['error'] ?? '创建房间失败');
    }
    final room = CloudRoomSummary.fromJson(data);
    currentRoomPassword = password;
    currentRoomMode = room.roomMode;
    currentHostOnlyDraw = room.hostOnlyDraw;
    await connectRoom(
      room.code,
      asHost: true,
      password: password,
      roomMode: room.roomMode,
    );
    return room;
  }

  Future<CloudRoomSummary> verifyRoomPassword(
    String roomCode, {
    String password = '',
  }) async {
    final res = await http.post(
      _apiUri('/api/rooms/verify'),
      headers: {'Content-Type': 'application/json'},
      body: jsonEncode({'code': roomCode, 'password': password}),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) {
      throw Exception(data['error'] ?? '进入房间失败');
    }
    return CloudRoomSummary.fromJson(data);
  }

  Future<void> connectRoom(
    String roomCode, {
    bool asHost = false,
    String password = '',
    String roomMode = 'classic',
  }) async {
    final user = currentUser;
    if (user == null) {
      throw Exception('请先登录账号');
    }
    await disconnect();
    currentRoomCode = roomCode;
    currentRoomPassword = password;
    currentRoomMode = roomMode;
    isHost = asHost;
    final ch = WebSocketChannel.connect(
      _wsUri(roomCode, user.token, password: password),
    );
    _channel = ch;
    _wsSub = ch.stream.listen(
      (raw) {
        if (raw is! String) return;
        try {
          final decoded = jsonDecode(raw);
          if (decoded is Map<String, dynamic>) {
            if (decoded['type'] == 'welcome') {
              isHost = (decoded['isHost'] as bool?) ?? isHost;
              currentRoomMode =
                  (decoded['roomMode'] as String?) ?? currentRoomMode;
              currentHostOnlyDraw =
                  (decoded['hostOnlyDraw'] as bool?) ?? currentHostOnlyDraw;
            } else if (decoded['type'] == 'host_only_draw') {
              currentHostOnlyDraw =
                  (decoded['enabled'] as bool?) ?? currentHostOnlyDraw;
            }
            _messageController.add(decoded);
          }
        } catch (_) {}
      },
      onDone: () {
        _channel = null;
        currentRoomCode = null;
      },
      onError: (_) {
        _channel = null;
        currentRoomCode = null;
      },
    );
  }

  void send(Map<String, dynamic> payload) {
    final ch = _channel;
    if (ch == null) return;
    ch.sink.add(jsonEncode(payload));
  }

  Future<void> disconnect() async {
    await _wsSub?.cancel();
    _wsSub = null;
    await _channel?.sink.close();
    _channel = null;
    currentRoomCode = null;
    isHost = false;
  }

  Future<void> dispose() async {
    await disconnect();
    await _messageController.close();
  }

  Map<String, String> get _authHeaders {
    final token = currentUser?.token ?? '';
    return {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer $token',
    };
  }

  Future<Map<String, dynamic>> fetchAdminOverview() async {
    final res = await http.get(
      _apiUri('/api/admin/overview'),
      headers: _authHeaders,
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '获取概览失败');
    return data;
  }

  Future<List<Map<String, dynamic>>> fetchAdminUsers() async {
    final res = await http.get(
      _apiUri('/api/admin/users'),
      headers: _authHeaders,
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '获取用户失败');
    return ((data['users'] as List?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .toList();
  }

  Future<void> toggleUserBan(String username, bool banned) async {
    final res = await http.post(
      _apiUri('/api/admin/users/toggle-ban'),
      headers: _authHeaders,
      body: jsonEncode({'username': username, 'banned': banned}),
    );
    if (res.statusCode != 200) {
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      throw Exception(data['error'] ?? '操作失败');
    }
  }

  Future<void> setUserRole(String username, String role) async {
    final res = await http.post(
      _apiUri('/api/admin/users/set-role'),
      headers: _authHeaders,
      body: jsonEncode({'username': username, 'role': role}),
    );
    if (res.statusCode != 200) {
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      throw Exception(data['error'] ?? '操作失败');
    }
  }

  Future<void> closeRoom(String code) async {
    final res = await http.post(
      _apiUri('/api/admin/rooms/close'),
      headers: _authHeaders,
      body: jsonEncode({'code': code}),
    );
    if (res.statusCode != 200) {
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      throw Exception(data['error'] ?? '关闭房间失败');
    }
  }

  Future<void> broadcastAnnouncement(String text) async {
    final res = await http.post(
      _apiUri('/api/admin/broadcast'),
      headers: _authHeaders,
      body: jsonEncode({'text': text}),
    );
    if (res.statusCode != 200) {
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      throw Exception(data['error'] ?? '发送公告失败');
    }
  }

  Future<List<Map<String, dynamic>>> fetchCloudWords() async {
    final res = await http.get(
      _apiUri('/api/admin/words'),
      headers: _authHeaders,
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '获取词库失败');
    return ((data['words'] as List?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .toList();
  }

  Future<void> addCloudWord(String word, String category) async {
    final res = await http.post(
      _apiUri('/api/admin/words'),
      headers: _authHeaders,
      body: jsonEncode({'word': word, 'category': category}),
    );
    if (res.statusCode != 200) {
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      throw Exception(data['error'] ?? '添加词条失败');
    }
  }

  Future<void> deleteCloudWord(int id) async {
    final res = await http.delete(
      _apiUri('/api/admin/words', {'id': '$id'}),
      headers: _authHeaders,
    );
    if (res.statusCode != 200) {
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      throw Exception(data['error'] ?? '删除词条失败');
    }
  }

  Future<CloudHomeFeed> fetchHomeFeed() async {
    final res = await http.get(_apiUri('/api/home-feed'));
    if (res.statusCode != 200) return const CloudHomeFeed();
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    return CloudHomeFeed(
      notice: (data['notice'] as String?) ?? '',
      showPublicRooms: (data['showPublicRooms'] as bool?) ?? true,
      showFeaturedArt: (data['showFeaturedArt'] as bool?) ?? true,
      rooms: ((data['rooms'] as List?) ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(CloudRoomSummary.fromJson)
          .toList(),
      featuredArtworks: ((data['featuredArtworks'] as List?) ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(CloudReviewItem.fromJson)
          .toList(),
    );
  }

  Future<void> uploadReview({
    required String mode,
    required String word,
    required String author,
    required List<Map<String, dynamic>> marks,
    String roomCode = '',
  }) async {
    if (marks.isEmpty) return;
    await http.post(
      _apiUri('/api/reviews'),
      headers: _authHeaders,
      body: jsonEncode({
        'mode': mode,
        'word': word,
        'author': author,
        'roomCode': roomCode,
        'marks': marks,
      }),
    );
  }

  Future<Map<String, dynamic>> fetchAdminSettings() async {
    final res = await http.get(
      _apiUri('/api/admin/settings'),
      headers: _authHeaders,
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '获取配置失败');
    return data;
  }

  Future<Map<String, dynamic>> saveAdminSettings({
    required int maxSoloReviews,
    required int maxMultiReviews,
    required int maxRooms,
    required bool showPublicRooms,
    required bool showFeaturedArt,
    required String notice,
  }) async {
    final res = await http.post(
      _apiUri('/api/admin/settings'),
      headers: _authHeaders,
      body: jsonEncode({
        'maxSoloReviews': maxSoloReviews,
        'maxMultiReviews': maxMultiReviews,
        'maxRooms': maxRooms,
        'showPublicRooms': showPublicRooms,
        'showFeaturedArt': showFeaturedArt,
        'notice': notice,
      }),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '保存配置失败');
    return data;
  }

  Future<List<CloudReviewItem>> fetchAdminReviews() async {
    final res = await http.get(
      _apiUri('/api/admin/reviews'),
      headers: _authHeaders,
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '获取复盘失败');
    return ((data['reviews'] as List?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .map(CloudReviewItem.fromJson)
        .toList();
  }

  Future<void> toggleReviewFeatured(int id, bool featured) async {
    final res = await http.post(
      _apiUri('/api/admin/reviews/feature'),
      headers: _authHeaders,
      body: jsonEncode({'id': id, 'featured': featured}),
    );
    if (res.statusCode != 200) throw Exception('更新精选失败');
  }

  Future<void> deleteCloudReview(int id) async {
    final res = await http.delete(
      _apiUri('/api/admin/reviews', {'id': '$id'}),
      headers: _authHeaders,
    );
    if (res.statusCode != 200) throw Exception('删除复盘失败');
  }

  Future<List<Map<String, dynamic>>> fetchLeaderboard() async {
    final res = await http.get(_apiUri('/api/leaderboard'));
    if (res.statusCode != 200) return const [];
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    return ((data['leaderboard'] as List?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .toList();
  }

  Future<int> cleanupAdminData(String mode) async {
    final res = await http.post(
      _apiUri('/api/admin/data/cleanup'),
      headers: _authHeaders,
      body: jsonEncode({'mode': mode}),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) {
      throw Exception(data['error'] ?? '清理失败');
    }
    return (data['deleted'] as num?)?.toInt() ?? 0;
  }

  Future<String> exportAdminData() async {
    final res = await http.get(
      _apiUri('/api/admin/data/export'),
      headers: _authHeaders,
    );
    if (res.statusCode != 200) throw Exception('导出数据失败');
    return const JsonEncoder.withIndent('  ').convert(jsonDecode(res.body));
  }

  Future<void> bindEmail(String email) async {
    final res = await http.post(
      _apiUri('/api/user/bind-email'),
      headers: _authHeaders,
      body: jsonEncode({'email': email}),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '绑定邮箱失败');
  }

  Future<void> requestEmailVerification() async {
    final res = await http.post(
      _apiUri('/api/user/request-email-verification'),
      headers: _authHeaders,
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '请求验证失败');
  }

  Future<void> verifyEmail(String token) async {
    final res = await http.post(
      _apiUri('/api/user/verify-email'),
      headers: _authHeaders,
      body: jsonEncode({'token': token}),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '邮箱验证失败');
  }

  Future<void> changePassword(
    String oldPassword,
    String newPassword, {
    bool revokeOtherSessions = true,
  }) async {
    final res = await http.post(
      _apiUri('/api/user/change-password'),
      headers: _authHeaders,
      body: jsonEncode({
        'oldPassword': oldPassword,
        'newPassword': newPassword,
        'revokeOtherSessions': revokeOtherSessions,
      }),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '修改密码失败');
  }

  Future<void> adminSetEmailVerified(String username, bool verified) async {
    final res = await http.post(
      _apiUri('/api/admin/users/verify-email'),
      headers: _authHeaders,
      body: jsonEncode({'username': username, 'verified': verified}),
    );
    if (res.statusCode != 200) throw Exception('更新邮箱验证状态失败');
  }

  Future<void> adminDeleteUser(String username) async {
    final res = await http.delete(
      _apiUri('/api/admin/users', {'username': username}),
      headers: _authHeaders,
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '删除用户失败');
  }

  Future<void> suggestWord({
    required String word,
    String alias = '',
    String hint = '',
  }) async {
    final res = await http.post(
      _apiUri('/api/words/suggest'),
      headers: _authHeaders,
      body: jsonEncode({'word': word, 'alias': alias, 'hint': hint}),
    );
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode != 200) throw Exception(data['error'] ?? '提交建议失败');
  }
}
