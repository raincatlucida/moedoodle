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
  });

  final String token;
  final String username;
  final String nickname;
  final String role;

  bool get isAdmin => role == 'admin';
}

class CloudRoomSummary {
  const CloudRoomSummary({
    required this.code,
    required this.title,
    required this.host,
    required this.playerCount,
    required this.maxPlayers,
    required this.rounds,
    required this.drawSeconds,
    required this.category,
  });

  final String code;
  final String title;
  final String host;
  final int playerCount;
  final int maxPlayers;
  final int rounds;
  final int drawSeconds;
  final String category;

  factory CloudRoomSummary.fromJson(Map<String, dynamic> json) {
    return CloudRoomSummary(
      code: (json['code'] as String?) ?? '',
      title: (json['title'] as String?) ?? '画室',
      host: (json['host'] as String?) ?? '',
      playerCount: (json['playerCount'] as num?)?.toInt() ?? 0,
      maxPlayers: (json['maxPlayers'] as num?)?.toInt() ?? 8,
      rounds: (json['rounds'] as num?)?.toInt() ?? 2,
      drawSeconds: (json['drawSeconds'] as num?)?.toInt() ?? 75,
      category: (json['category'] as String?) ?? '全部',
    );
  }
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

  Uri _wsUri(String roomCode, String token) {
    final base = Uri.parse(serverUrl.trim());
    final scheme = base.scheme == 'https' ? 'wss' : 'ws';
    return base.replace(
      scheme: scheme,
      path: '/ws',
      queryParameters: {'room': roomCode, 'token': token},
    );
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

  Future<CloudRoomSummary> createAndJoinRoom({
    required String title,
    required int maxPlayers,
    required int rounds,
    required int drawSeconds,
    required String category,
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
    await connectRoom(room.code, asHost: true);
    return room;
  }

  Future<void> connectRoom(String roomCode, {bool asHost = false}) async {
    final user = currentUser;
    if (user == null) {
      throw Exception('请先登录账号');
    }
    await disconnect();
    currentRoomCode = roomCode;
    isHost = asHost;
    final ch = WebSocketChannel.connect(_wsUri(roomCode, user.token));
    _channel = ch;
    _wsSub = ch.stream.listen(
      (raw) {
        if (raw is! String) return;
        try {
          final decoded = jsonDecode(raw);
          if (decoded is Map<String, dynamic>) {
            if (decoded['type'] == 'welcome') {
              isHost = (decoded['isHost'] as bool?) ?? isHost;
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
}
