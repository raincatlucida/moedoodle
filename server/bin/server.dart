import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:sqlite3/sqlite3.dart';

class _RoomMember {
  _RoomMember({
    required this.id,
    required this.username,
    required this.nickname,
    required this.isHost,
    required this.socket,
  });

  final int id;
  final String username;
  final String nickname;
  final bool isHost;
  final WebSocket socket;
  int score = 0;
  bool hasGuessed = false;

  Map<String, dynamic> toJson() => {
        'id': id,
        'name': nickname,
        'score': score,
        'isHost': isHost,
        'hasGuessed': hasGuessed,
      };
}

class _CloudRoom {
  _CloudRoom({
    required this.code,
    required this.title,
    required this.hostUsername,
    required this.maxPlayers,
    required this.rounds,
    required this.drawSeconds,
    required this.category,
    this.roomMode = 'classic',
    this.hostOnlyDraw = false,
    this.password = '',
  });

  final String code;
  final String title;
  final String hostUsername;
  final String roomMode;
  bool hostOnlyDraw;
  final String password;
  int maxPlayers;
  int rounds;
  int drawSeconds;
  String category;
  String phase = 'lobby';
  int nextPlayerId = 1;
  final List<_RoomMember> members = [];
  final List<Map<String, dynamic>> currentMarks = [];
  final Map<String, int> scoreSnapshots = {};
  final Set<int> skipVotes = {};
  final Set<int> restartVotes = {};
  final Map<int, Set<int>> kickVotes = {};

  bool get hasPassword => password.isNotEmpty;

  Map<String, dynamic> toSummaryJson() => {
        'code': code,
        'title': title,
        'host': hostUsername,
        'roomMode': roomMode,
        'hostOnlyDraw': hostOnlyDraw,
        'playerCount': members.length,
        'maxPlayers': maxPlayers,
        'rounds': rounds,
        'drawSeconds': drawSeconds,
        'category': category,
        'phase': phase,
        'hasPassword': hasPassword,
      };

  void broadcast(Map<String, dynamic> payload, {int? excludeId}) {
    final encoded = jsonEncode(payload);
    for (final m in List<_RoomMember>.from(members)) {
      if (excludeId != null && m.id == excludeId) continue;
      try {
        m.socket.add(encoded);
      } catch (_) {}
    }
  }

  void broadcastRoster() {
    broadcast({
      'type': 'roster',
      'players': members.map((m) => m.toJson()).toList(),
      'maxPlayers': maxPlayers,
      'drawSeconds': drawSeconds,
      'category': category,
      'rounds': rounds,
    });
  }
}

class MoewDoodleCloudServer {
  MoewDoodleCloudServer({required this.dbPath, required this.webBuildDir});

  final String dbPath;
  final Directory webBuildDir;
  late final Database _db;
  HttpServer? _server;
  final Map<String, _CloudRoom> _rooms = {};
  final Random _rng = Random.secure();
  final DateTime _startedAt = DateTime.now();

  void initDb() {
    File(dbPath).parent.createSync(recursive: true);
    _db = sqlite3.open(dbPath);
    _db.execute('''
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        nickname TEXT NOT NULL,
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        banned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    ''');
    final cols = _db
        .select('PRAGMA table_info(users)')
        .map((r) => r['name'] as String)
        .toSet();
    if (!cols.contains('role')) {
      _db.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
    }
    if (!cols.contains('banned')) {
      _db.execute('ALTER TABLE users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0');
    }
    for (final col in const [
      "ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''",
      'ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0',
      "ALTER TABLE users ADD COLUMN verification_token TEXT NOT NULL DEFAULT ''",
      'ALTER TABLE users ADD COLUMN verification_expires INTEGER NOT NULL DEFAULT 0',
    ]) {
      try {
        _db.execute(col);
      } catch (_) {}
    }

    _db.execute('''
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    ''');
    _db.execute('''
      CREATE TABLE IF NOT EXISTS word_bank (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        word TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    ''');
    _db.execute('''
      CREATE TABLE IF NOT EXISTS match_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_code TEXT NOT NULL,
        title TEXT NOT NULL,
        player_count INTEGER NOT NULL,
        winner TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    ''');
    _db.execute('''
      CREATE TABLE IF NOT EXISTS server_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    ''');
    _db.execute('''
      CREATE TABLE IF NOT EXISTS cloud_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mode TEXT NOT NULL,
        word TEXT NOT NULL,
        author TEXT NOT NULL,
        room_code TEXT NOT NULL,
        strokes_json TEXT NOT NULL,
        featured INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    ''');
    _db.execute('''
      CREATE TABLE IF NOT EXISTS word_suggestions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        word TEXT NOT NULL,
        alias TEXT NOT NULL DEFAULT '',
        hint TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
    ''');
    for (final col in const [
      'ALTER TABLE users ADD COLUMN total_score INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE users ADD COLUMN flowers_received INTEGER NOT NULL DEFAULT 0',
    ]) {
      try {
        _db.execute(col);
      } catch (_) {}
    }

    final defaults = {
      'max_solo_reviews': '20',
      'max_multi_reviews': '50',
      'max_rooms': '20',
      'show_public_rooms': '1',
      'show_featured_art': '1',
      'notice': '',
    };
    for (final entry in defaults.entries) {
      _db.execute(
        'INSERT OR IGNORE INTO server_settings (key, value) VALUES (?, ?)',
        [entry.key, entry.value],
      );
    }
  }

  Map<String, dynamic> _loadSettings() {
    final rows = _db.select('SELECT key, value FROM server_settings');
    final map = <String, String>{};
    for (final r in rows) {
      map[r['key'] as String] = r['value'] as String;
    }
    return {
      'maxSoloReviews': int.tryParse(map['max_solo_reviews'] ?? '') ?? 20,
      'maxMultiReviews': int.tryParse(map['max_multi_reviews'] ?? '') ?? 50,
      'maxRooms': int.tryParse(map['max_rooms'] ?? '') ?? 20,
      'showPublicRooms': (map['show_public_rooms'] ?? '1') == '1',
      'showFeaturedArt': (map['show_featured_art'] ?? '1') == '1',
      'notice': map['notice'] ?? '',
    };
  }

  void _trimReviewsForMode(String mode, int maxKeep) {
    final rows = _db.select(
      'SELECT id FROM cloud_reviews WHERE mode = ? AND featured = 0 ORDER BY id DESC',
      [mode],
    );
    if (rows.length <= maxKeep) return;
    for (var i = maxKeep; i < rows.length; i++) {
      _db.execute('DELETE FROM cloud_reviews WHERE id = ?', [rows[i]['id']]);
    }
  }

  String _randomHex(int bytes) {
    final buf = StringBuffer();
    for (var i = 0; i < bytes; i++) {
      buf.write(_rng.nextInt(256).toRadixString(16).padLeft(2, '0'));
    }
    return buf.toString();
  }

  String _hashPassword(String password, String salt) {
    return sha256.convert(utf8.encode('$salt:$password')).toString();
  }

  Map<String, dynamic>? _authenticate(String? token) {
    if (token == null || token.isEmpty) return null;
    final rows = _db.select(
      '''
      SELECT u.username, u.nickname, u.role, u.banned
      FROM sessions s
      JOIN users u ON u.username = s.username
      WHERE s.token = ?
      LIMIT 1
      ''',
      [token],
    );
    if (rows.isEmpty) return null;
    final row = rows.first;
    if ((row['banned'] as int? ?? 0) != 0) return null;
    return {
      'username': row['username'] as String,
      'nickname': row['nickname'] as String,
      'role': row['role'] as String,
    };
  }

  Future<int> start({int port = 8080}) async {
    initDb();
    _server = await HttpServer.bind(InternetAddress.anyIPv4, port);
    _server!.listen(_handleRequest);
    return _server!.port;
  }

  Future<void> stop() async {
    await _server?.close(force: true);
    _db.dispose();
  }

  Future<void> _handleRequest(HttpRequest req) async {
    _setCors(req.response);
    if (req.method == 'OPTIONS') {
      req.response.statusCode = HttpStatus.noContent;
      await req.response.close();
      return;
    }

    final path = req.uri.path;
    if (path == '/ws' && WebSocketTransformer.isUpgradeRequest(req)) {
      await _handleWebSocket(req);
      return;
    }

    if (path.startsWith('/api/')) {
      await _handleApi(req);
      return;
    }

    await _serveStatic(req);
  }

  void _setCors(HttpResponse res) {
    res.headers.set('Access-Control-Allow-Origin', '*');
    res.headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }

  Future<Map<String, dynamic>> _readJsonBody(HttpRequest req) async {
    final raw = await utf8.decoder.bind(req).join();
    if (raw.trim().isEmpty) return {};
    final decoded = jsonDecode(raw);
    return decoded is Map<String, dynamic> ? decoded : {};
  }

  Future<void> _sendJson(
    HttpResponse res,
    int statusCode,
    Map<String, dynamic> body,
  ) async {
    res.statusCode = statusCode;
    res.headers.contentType =
        ContentType('application', 'json', charset: 'utf-8');
    res.write(jsonEncode(body));
    await res.close();
  }

  String? _bearerToken(HttpRequest req) {
    final auth = req.headers.value('authorization') ?? '';
    if (auth.startsWith('Bearer ')) {
      return auth.substring(7).trim();
    }
    return req.uri.queryParameters['token'];
  }

  Future<void> _handleApi(HttpRequest req) async {
    final path = req.uri.path;
    try {
      if (req.method == 'GET' && path == '/api/auth/setup-status') {
        final countRow = _db.select('SELECT COUNT(*) AS c FROM users').first;
        final needsSetup = (countRow['c'] as int? ?? 0) == 0;
        await _sendJson(req.response, 200, {'needsAdminSetup': needsSetup});
        return;
      }

      if (req.method == 'POST' && path == '/api/auth/setup-admin') {
        final countRow = _db.select('SELECT COUNT(*) AS c FROM users').first;
        if ((countRow['c'] as int? ?? 0) > 0) {
          await _sendJson(req.response, 409, {'error': '管理员已初始化，无法重复初始化'});
          return;
        }
        final body = await _readJsonBody(req);
        final username = (body['username'] as String? ?? '').trim();
        final password = (body['password'] as String? ?? '');
        final rawNick = (body['nickname'] as String? ?? '').trim();
        final nickname = rawNick.isEmpty ? '管理员' : rawNick;
        if (username.length < 2 || password.length < 4) {
          await _sendJson(req.response, 400, {
            'error': '管理员账号至少 2 位，密码至少 4 位',
          });
          return;
        }
        final salt = _randomHex(16);
        final hash = _hashPassword(password, salt);
        final now = DateTime.now().millisecondsSinceEpoch;
        _db.execute(
          'INSERT INTO users (username, nickname, salt, password_hash, role, banned, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
          [username, nickname, salt, hash, 'admin', now],
        );
        final token = _randomHex(24);
        _db.execute(
          'INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)',
          [token, username, now],
        );
        await _sendJson(req.response, 200, {
          'token': token,
          'username': username,
          'nickname': nickname,
          'role': 'admin',
        });
        return;
      }

      if (req.method == 'POST' && path == '/api/auth/guest') {
        final body = await _readJsonBody(req);
        final rawNick = (body['nickname'] as String? ?? '').trim();
        final suffix = _randomHex(3);
        final username = 'guest_$suffix';
        final nickname = rawNick.isEmpty ? '游客_$suffix' : rawNick;
        final token = _randomHex(24);
        final now = DateTime.now().millisecondsSinceEpoch;
        _db.execute(
          'INSERT INTO users (username, nickname, salt, password_hash, role, banned, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
          [username, nickname, 'guest', 'guest', 'guest', now],
        );
        _db.execute(
          'INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)',
          [token, username, now],
        );
        await _sendJson(req.response, 200, {
          'token': token,
          'username': username,
          'nickname': nickname,
          'role': 'guest',
        });
        return;
      }

      if (req.method == 'POST' && path == '/api/auth/register') {
        final body = await _readJsonBody(req);
        final username = (body['username'] as String? ?? '').trim();
        final password = (body['password'] as String? ?? '');
        final rawNick = (body['nickname'] as String? ?? '').trim();
        final nickname = rawNick.isEmpty ? username : rawNick;
        if (username.length < 2 || password.length < 4) {
          await _sendJson(req.response, 400, {
            'error': '用户名至少 2 位，密码至少 4 位',
          });
          return;
        }
        final existing = _db.select(
          'SELECT id FROM users WHERE username = ? LIMIT 1',
          [username],
        );
        if (existing.isNotEmpty) {
          await _sendJson(req.response, 409, {'error': '该用户名已存在'});
          return;
        }
        final countRow = _db.select('SELECT COUNT(*) AS c FROM users').first;
        final isFirstUser = (countRow['c'] as int? ?? 0) == 0;
        final role = isFirstUser ? 'admin' : 'user';
        final salt = _randomHex(16);
        final hash = _hashPassword(password, salt);
        final now = DateTime.now().millisecondsSinceEpoch;
        _db.execute(
          'INSERT INTO users (username, nickname, salt, password_hash, role, banned, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
          [username, nickname, salt, hash, role, now],
        );
        final token = _randomHex(24);
        _db.execute(
          'INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)',
          [token, username, now],
        );
        await _sendJson(req.response, 200, {
          'token': token,
          'username': username,
          'nickname': nickname,
          'role': role,
        });
        return;
      }

      if (req.method == 'POST' && path == '/api/auth/login') {
        final body = await _readJsonBody(req);
        final username = (body['username'] as String? ?? '').trim();
        final password = (body['password'] as String? ?? '');
        final rows = _db.select(
          'SELECT username, nickname, salt, password_hash, role, banned FROM users WHERE username = ? LIMIT 1',
          [username],
        );
        if (rows.isEmpty) {
          await _sendJson(req.response, 401, {'error': '用户名或密码错误'});
          return;
        }
        final row = rows.first;
        if ((row['banned'] as int? ?? 0) != 0) {
          await _sendJson(req.response, 403, {'error': '该账号已被管理员封禁'});
          return;
        }
        final expected = row['password_hash'] as String;
        final actual = _hashPassword(password, row['salt'] as String);
        if (expected != actual) {
          await _sendJson(req.response, 401, {'error': '用户名或密码错误'});
          return;
        }
        final token = _randomHex(24);
        final now = DateTime.now().millisecondsSinceEpoch;
        _db.execute(
          'INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)',
          [token, username, now],
        );
        await _sendJson(req.response, 200, {
          'token': token,
          'username': row['username'],
          'nickname': row['nickname'],
          'role': row['role'],
        });
        return;
      }

      if (req.method == 'GET' && path == '/api/auth/me') {
        final user = _authenticate(_bearerToken(req));
        if (user == null) {
          await _sendJson(req.response, 401, {'error': '未登录或会话已过期'});
          return;
        }
        await _sendJson(req.response, 200, user);
        return;
      }

      if (req.method == 'GET' && path == '/api/home-feed') {
        final cfg = _loadSettings();
        final showRooms = cfg['showPublicRooms'] == true;
        final showFeatured = cfg['showFeaturedArt'] == true;
        final rooms = showRooms
            ? _rooms.values
                .where((r) => r.members.isNotEmpty || r.phase == 'lobby')
                .map((r) => r.toSummaryJson())
                .toList()
            : <Map<String, dynamic>>[];
        final featuredRows = showFeatured
            ? _db.select(
                'SELECT id, mode, word, author, room_code, strokes_json, created_at FROM cloud_reviews WHERE featured = 1 ORDER BY id DESC LIMIT 12',
              )
            : <Row>[];
        await _sendJson(req.response, 200, {
          'notice': cfg['notice'],
          'showPublicRooms': showRooms,
          'showFeaturedArt': showFeatured,
          'rooms': rooms,
          'featuredArtworks': [
            for (final r in featuredRows)
              {
                'id': r['id'],
                'mode': r['mode'],
                'word': r['word'],
                'author': r['author'],
                'roomCode': r['room_code'],
                'strokesJson': r['strokes_json'],
                'createdAt': r['created_at'],
              },
          ],
        });
        return;
      }

      if (req.method == 'POST' && path == '/api/user/bind-email') {
        final user = _authenticate(_bearerToken(req));
        if (user == null || (user['username'] as String).startsWith('guest_')) {
          await _sendJson(req.response, 401, {'error': '请先登录正式账号'});
          return;
        }
        final body = await _readJsonBody(req);
        final email = (body['email'] as String? ?? '').trim().toLowerCase();
        final valid = RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(email);
        if (!valid) {
          await _sendJson(req.response, 400, {'error': '邮箱格式不正确'});
          return;
        }
        final token = _randomHex(16);
        final expires =
            DateTime.now().add(const Duration(minutes: 30)).millisecondsSinceEpoch;
        _db.execute(
          'UPDATE users SET email = ?, email_verified = 0, verification_token = ?, verification_expires = ? WHERE username = ?',
          [email, token, expires, user['username']],
        );
        await _sendJson(req.response, 200, {
          'ok': true,
          'email': email,
          'emailVerified': false,
          'status': 'pending_smtp_integration',
        });
        return;
      }

      if (req.method == 'POST' &&
          path == '/api/user/request-email-verification') {
        final user = _authenticate(_bearerToken(req));
        if (user == null || (user['username'] as String).startsWith('guest_')) {
          await _sendJson(req.response, 401, {'error': '请先登录正式账号'});
          return;
        }
        final row = _db.select(
          'SELECT email, email_verified FROM users WHERE username = ?',
          [user['username']],
        ).firstOrNull;
        final email = (row?['email'] as String?) ?? '';
        if (email.isEmpty) {
          await _sendJson(req.response, 400, {'error': '请先绑定邮箱'});
          return;
        }
        final token = _randomHex(16);
        final expires =
            DateTime.now().add(const Duration(minutes: 30)).millisecondsSinceEpoch;
        _db.execute(
          'UPDATE users SET verification_token = ?, verification_expires = ? WHERE username = ?',
          [token, expires, user['username']],
        );
        await _sendJson(req.response, 200, {
          'ok': true,
          'email': email,
          'status': 'pending_smtp_integration',
        });
        return;
      }

      if (req.method == 'POST' && path == '/api/user/verify-email') {
        final user = _authenticate(_bearerToken(req));
        if (user == null) {
          await _sendJson(req.response, 401, {'error': '请先登录'});
          return;
        }
        final body = await _readJsonBody(req);
        final inputToken = (body['token'] as String? ?? '').trim();
        final row = _db.select(
          'SELECT verification_token, verification_expires FROM users WHERE username = ?',
          [user['username']],
        ).firstOrNull;
        final storedToken = (row?['verification_token'] as String?) ?? '';
        final expires = (row?['verification_expires'] as int?) ?? 0;
        final now = DateTime.now().millisecondsSinceEpoch;
        if (inputToken.isEmpty ||
            storedToken.isEmpty ||
            inputToken != storedToken ||
            now > expires) {
          await _sendJson(req.response, 400, {'error': '验证码无效或已过期'});
          return;
        }
        _db.execute(
          "UPDATE users SET email_verified = 1, verification_token = '', verification_expires = 0 WHERE username = ?",
          [user['username']],
        );
        await _sendJson(req.response, 200, {'ok': true, 'emailVerified': true});
        return;
      }

      if (req.method == 'POST' && path == '/api/user/change-password') {
        final user = _authenticate(_bearerToken(req));
        if (user == null || (user['username'] as String).startsWith('guest_')) {
          await _sendJson(req.response, 401, {'error': '请先登录正式账号'});
          return;
        }
        final body = await _readJsonBody(req);
        final oldPassword = (body['oldPassword'] as String? ?? '');
        final newPassword = (body['newPassword'] as String? ?? '');
        if (newPassword.length < 4) {
          await _sendJson(req.response, 400, {'error': '新密码至少需要 4 位'});
          return;
        }
        final row = _db.select(
          'SELECT salt, password_hash FROM users WHERE username = ?',
          [user['username']],
        ).firstOrNull;
        if (row == null ||
            _hashPassword(oldPassword, row['salt'] as String) !=
                row['password_hash']) {
          await _sendJson(req.response, 403, {'error': '原密码不正确'});
          return;
        }
        final newSalt = _randomHex(16);
        final newHash = _hashPassword(newPassword, newSalt);
        _db.execute(
          'UPDATE users SET salt = ?, password_hash = ? WHERE username = ?',
          [newSalt, newHash, user['username']],
        );
        if (body['revokeOtherSessions'] == true) {
          _db.execute(
            'DELETE FROM sessions WHERE username = ? AND token != ?',
            [user['username'], _bearerToken(req) ?? ''],
          );
        }
        await _sendJson(req.response, 200, {'ok': true});
        return;
      }

      if (req.method == 'POST' && path == '/api/words/suggest') {
        final user = _authenticate(_bearerToken(req));
        final body = await _readJsonBody(req);
        final word = (body['word'] as String? ?? '').trim();
        final alias = (body['alias'] as String? ?? '').trim();
        final hint = (body['hint'] as String? ?? '').trim();
        if (word.isEmpty || (alias.isEmpty && hint.isEmpty)) {
          await _sendJson(req.response, 400, {'error': '请填写别名或小猫提示内容'});
          return;
        }
        _db.execute(
          'INSERT INTO word_suggestions (word, alias, hint, author, created_at) VALUES (?, ?, ?, ?, ?)',
          [
            word,
            alias,
            hint,
            (user?['nickname'] as String?) ?? '匿名画家',
            DateTime.now().millisecondsSinceEpoch,
          ],
        );
        await _sendJson(req.response, 200, {'ok': true});
        return;
      }

      if (req.method == 'GET' && path == '/api/leaderboard') {
        final rows = _db.select(
          'SELECT username, nickname, total_score, flowers_received FROM users WHERE is_banned = 0 ORDER BY total_score DESC, flowers_received DESC LIMIT 20',
        );
        await _sendJson(req.response, 200, {
          'leaderboard': [
            for (final r in rows)
              {
                'username': r['username'],
                'nickname': r['nickname'],
                'totalScore': r['total_score'],
                'flowersReceived': r['flowers_received'],
              },
          ],
        });
        return;
      }

      if (req.method == 'GET' && path == '/api/rooms') {
        final list = _rooms.values
            .where((r) => r.members.isNotEmpty || r.phase == 'lobby')
            .map((r) => r.toSummaryJson())
            .toList();
        await _sendJson(req.response, 200, {'rooms': list});
        return;
      }

      if (req.method == 'POST' && path == '/api/rooms') {
        final user = _authenticate(_bearerToken(req));
        if (user == null) {
          await _sendJson(req.response, 401, {'error': '请先登录账号再创建房间'});
          return;
        }
        final cfg = _loadSettings();
        final maxRooms = cfg['maxRooms'] as int;
        if (_rooms.length >= maxRooms) {
          await _sendJson(req.response, 429, {
            'error': '服务器房间已满（上限 $maxRooms 间），请稍后再试',
          });
          return;
        }
        final body = await _readJsonBody(req);
        var code = '';
        for (var i = 0; i < 10; i++) {
          final candidate = (100000 + _rng.nextInt(900000)).toString();
          if (!_rooms.containsKey(candidate)) {
            code = candidate;
            break;
          }
        }
        final room = _CloudRoom(
          code: code,
          title: (body['title'] as String? ?? '${user['nickname']} 的画室').trim(),
          hostUsername: user['username'] as String,
          roomMode: (body['roomMode'] as String? ?? 'classic') == 'tea'
              ? 'tea'
              : 'classic',
          hostOnlyDraw: body['hostOnlyDraw'] == true,
          password: (body['password'] as String? ?? '').trim(),
          maxPlayers: ((body['maxPlayers'] as num?)?.toInt() ?? 8).clamp(2, 8),
          rounds: ((body['rounds'] as num?)?.toInt() ?? 2).clamp(1, 5),
          drawSeconds:
              ((body['drawSeconds'] as num?)?.toInt() ?? 75).clamp(45, 120),
          category: (body['category'] as String? ?? '全部'),
        );
        _rooms[code] = room;
        await _sendJson(req.response, 200, room.toSummaryJson());
        return;
      }

      if (req.method == 'POST' && path == '/api/rooms/verify') {
        final body = await _readJsonBody(req);
        final code = (body['code'] as String? ?? '').trim();
        final password = (body['password'] as String? ?? '').trim();
        final room = _rooms[code];
        if (room == null) {
          await _sendJson(req.response, 404, {'error': '房间不存在或已解散'});
          return;
        }
        if (room.hasPassword && room.password != password) {
          await _sendJson(req.response, 403, {'error': '房间密码错误'});
          return;
        }
        await _sendJson(req.response, 200, room.toSummaryJson());
        return;
      }

      if (req.method == 'POST' && path == '/api/reviews') {
        final body = await _readJsonBody(req);
        final user = _authenticate(_bearerToken(req));
        final mode = (body['mode'] as String? ?? 'solo') == 'multiplayer'
            ? 'multiplayer'
            : 'solo';
        final word = (body['word'] as String? ?? '作品').trim();
        final rawAuthor = (body['author'] as String? ?? '').trim();
        final author = rawAuthor.isNotEmpty
            ? rawAuthor
            : (user?['nickname'] as String? ?? '小画家');
        final roomCode = (body['roomCode'] as String? ?? '').trim();
        final strokesJson = jsonEncode(body['marks'] ?? const []);
        final now = DateTime.now().millisecondsSinceEpoch;
        _db.execute(
          'INSERT INTO cloud_reviews (mode, word, author, room_code, strokes_json, featured, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
          [mode, word, author, roomCode, strokesJson, now],
        );
        final cfg = _loadSettings();
        final cap = mode == 'multiplayer'
            ? (cfg['maxMultiReviews'] as int)
            : (cfg['maxSoloReviews'] as int);
        _trimReviewsForMode(mode, cap);
        await _sendJson(req.response, 200, {'ok': true});
        return;
      }

      if (path.startsWith('/api/admin/')) {
        await _handleAdminApi(req, path);
        return;
      }

      await _sendJson(req.response, 404, {'error': 'Not Found'});
    } catch (e) {
      await _sendJson(req.response, 500, {'error': '服务器异常：$e'});
    }
  }

  Future<void> _handleAdminApi(HttpRequest req, String path) async {
    final user = _authenticate(_bearerToken(req));
    if (user == null) {
      await _sendJson(req.response, 401, {'error': '未登录'});
      return;
    }
    if (user['role'] != 'admin') {
      await _sendJson(req.response, 403, {'error': '需要管理员权限'});
      return;
    }

    if (req.method == 'GET' && path == '/api/admin/overview') {
      final totalUsers =
          _db.select('SELECT COUNT(*) AS c FROM users').first['c'] as int? ?? 0;
      final totalWords =
          _db.select('SELECT COUNT(*) AS c FROM word_bank').first['c'] as int? ??
              0;
      final totalMatches =
          _db.select('SELECT COUNT(*) AS c FROM match_logs').first['c'] as int? ??
              0;
      final totalReviews =
          _db.select('SELECT COUNT(*) AS c FROM cloud_reviews').first['c']
                  as int? ??
              0;
      final soloReviews = _db
              .select("SELECT COUNT(*) AS c FROM cloud_reviews WHERE mode = 'solo'")
              .first['c'] as int? ??
          0;
      final multiReviews = _db
              .select("SELECT COUNT(*) AS c FROM cloud_reviews WHERE mode = 'multiplayer'")
              .first['c'] as int? ??
          0;
      final featuredReviews = _db
              .select('SELECT COUNT(*) AS c FROM cloud_reviews WHERE featured = 1')
              .first['c'] as int? ??
          0;
      var dbSizeBytes = 0;
      try {
        final dbFile = File('server/data/moewdoodle.db');
        if (dbFile.existsSync()) {
          dbSizeBytes = dbFile.lengthSync();
        }
      } catch (_) {}
      final onlinePlayers =
          _rooms.values.fold<int>(0, (sum, r) => sum + r.members.length);
      await _sendJson(req.response, 200, {
        'totalUsers': totalUsers,
        'activeRooms': _rooms.length,
        'onlinePlayers': onlinePlayers,
        'totalWords': totalWords,
        'totalMatches': totalMatches,
        'totalReviews': totalReviews,
        'soloReviews': soloReviews,
        'multiReviews': multiReviews,
        'featuredReviews': featuredReviews,
        'dbSizeBytes': dbSizeBytes,
        'uptimeSeconds': DateTime.now().difference(_startedAt).inSeconds,
        'rooms': _rooms.values.map((r) => r.toSummaryJson()).toList(),
      });
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/data/cleanup') {
      final body = await _readJsonBody(req);
      final mode = (body['mode'] as String? ?? '').trim();
      var deleted = 0;
      if (mode == 'non_featured_reviews') {
        final before = _db
                .select('SELECT COUNT(*) AS c FROM cloud_reviews WHERE featured = 0')
                .first['c'] as int? ??
            0;
        _db.execute('DELETE FROM cloud_reviews WHERE featured = 0');
        deleted = before;
      } else if (mode == 'all_reviews') {
        final before = _db
                .select('SELECT COUNT(*) AS c FROM cloud_reviews')
                .first['c'] as int? ??
            0;
        _db.execute('DELETE FROM cloud_reviews');
        deleted = before;
      } else if (mode == 'match_logs') {
        final before = _db
                .select('SELECT COUNT(*) AS c FROM match_logs')
                .first['c'] as int? ??
            0;
        _db.execute('DELETE FROM match_logs');
        deleted = before;
      } else {
        await _sendJson(req.response, 400, {'error': '未知清理类型'});
        return;
      }
      await _sendJson(req.response, 200, {'ok': true, 'deleted': deleted});
      return;
    }

    if (req.method == 'GET' && path == '/api/admin/data/export') {
      final words = _db.select('SELECT id, word, category, created_at FROM word_bank ORDER BY id ASC');
      final logs = _db.select('SELECT id, room_code, title, player_count, winner, created_at FROM match_logs ORDER BY id DESC LIMIT 200');
      final reviews = _db.select('SELECT id, mode, word, author, room_code, featured, created_at FROM cloud_reviews ORDER BY id DESC LIMIT 200');
      await _sendJson(req.response, 200, {
        'exportedAt': DateTime.now().toIso8601String(),
        'settings': _loadSettings(),
        'words': [for (final w in words) Map<String, dynamic>.from(w)],
        'matchLogs': [for (final l in logs) Map<String, dynamic>.from(l)],
        'reviews': [for (final r in reviews) Map<String, dynamic>.from(r)],
      });
      return;
    }

    if (req.method == 'GET' && path == '/api/admin/settings') {
      await _sendJson(req.response, 200, _loadSettings());
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/settings') {
      final body = await _readJsonBody(req);
      final maxSolo =
          ((body['maxSoloReviews'] as num?)?.toInt() ?? 20).clamp(1, 500);
      final maxMulti =
          ((body['maxMultiReviews'] as num?)?.toInt() ?? 50).clamp(1, 500);
      final maxRooms =
          ((body['maxRooms'] as num?)?.toInt() ?? 20).clamp(1, 200);
      final showPublicRooms = body['showPublicRooms'] == false ? '0' : '1';
      final showFeaturedArt = body['showFeaturedArt'] == false ? '0' : '1';
      final notice = (body['notice'] as String? ?? '').trim();

      final updates = {
        'max_solo_reviews': '$maxSolo',
        'max_multi_reviews': '$maxMulti',
        'max_rooms': '$maxRooms',
        'show_public_rooms': showPublicRooms,
        'show_featured_art': showFeaturedArt,
        'notice': notice,
      };
      for (final e in updates.entries) {
        _db.execute(
          'INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)',
          [e.key, e.value],
        );
      }
      _trimReviewsForMode('solo', maxSolo);
      _trimReviewsForMode('multiplayer', maxMulti);
      await _sendJson(req.response, 200, _loadSettings());
      return;
    }

    if (req.method == 'GET' && path == '/api/admin/reviews') {
      final rows = _db.select(
        'SELECT id, mode, word, author, room_code, strokes_json, featured, created_at FROM cloud_reviews ORDER BY id DESC',
      );
      await _sendJson(req.response, 200, {
        'reviews': [
          for (final r in rows)
            {
              'id': r['id'],
              'mode': r['mode'],
              'word': r['word'],
              'author': r['author'],
              'roomCode': r['room_code'],
              'strokesJson': r['strokes_json'],
              'featured': (r['featured'] as int? ?? 0) != 0,
              'createdAt': r['created_at'],
            },
        ],
      });
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/reviews/feature') {
      final body = await _readJsonBody(req);
      final id = (body['id'] as num?)?.toInt();
      final featured = body['featured'] == true ? 1 : 0;
      if (id == null) {
        await _sendJson(req.response, 400, {'error': '缺少复盘 id'});
        return;
      }
      _db.execute(
        'UPDATE cloud_reviews SET featured = ? WHERE id = ?',
        [featured, id],
      );
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'DELETE' && path == '/api/admin/reviews') {
      final id = int.tryParse(req.uri.queryParameters['id'] ?? '');
      if (id == null) {
        await _sendJson(req.response, 400, {'error': '缺少复盘 id'});
        return;
      }
      _db.execute('DELETE FROM cloud_reviews WHERE id = ?', [id]);
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'GET' && path == '/api/admin/users') {
      final rows = _db.select(
        'SELECT id, username, nickname, role, banned, email, email_verified, total_score, flowers_received, created_at FROM users ORDER BY id ASC',
      );
      await _sendJson(req.response, 200, {
        'users': [
          for (final r in rows)
            {
              'id': r['id'],
              'username': r['username'],
              'nickname': r['nickname'],
              'role': r['role'],
              'banned': (r['banned'] as int? ?? 0) != 0,
              'email': r['email'] ?? '',
              'emailVerified': (r['email_verified'] as int? ?? 0) != 0,
              'totalScore': r['total_score'] ?? 0,
              'flowersReceived': r['flowers_received'] ?? 0,
              'createdAt': r['created_at'],
            },
        ],
      });
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/users/verify-email') {
      final body = await _readJsonBody(req);
      final target = (body['username'] as String? ?? '').trim();
      final verified = body['verified'] == true ? 1 : 0;
      _db.execute(
        'UPDATE users SET email_verified = ? WHERE username = ?',
        [verified, target],
      );
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'DELETE' && path == '/api/admin/users') {
      final target = (req.uri.queryParameters['username'] ?? '').trim();
      if (target.isEmpty || target == user['username']) {
        await _sendJson(req.response, 400, {'error': '不能删除当前管理员自己'});
        return;
      }
      final row = _db.select(
        'SELECT role FROM users WHERE username = ?',
        [target],
      ).firstOrNull;
      if (row == null) {
        await _sendJson(req.response, 404, {'error': '用户不存在'});
        return;
      }
      if (row['role'] == 'admin') {
        await _sendJson(req.response, 400, {'error': '请先取消管理员权限再删除账号'});
        return;
      }
      _db.execute('DELETE FROM sessions WHERE username = ?', [target]);
      _db.execute('DELETE FROM users WHERE username = ?', [target]);
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/users/toggle-ban') {
      final body = await _readJsonBody(req);
      final target = (body['username'] as String? ?? '').trim();
      final banned = body['banned'] == true ? 1 : 0;
      if (target == user['username']) {
        await _sendJson(req.response, 400, {'error': '不能封禁当前管理员自己'});
        return;
      }
      _db.execute('UPDATE users SET banned = ? WHERE username = ?', [banned, target]);
      if (banned == 1) {
        _db.execute('DELETE FROM sessions WHERE username = ?', [target]);
        for (final room in _rooms.values) {
          final kicked =
              room.members.where((m) => m.username == target).toList();
          for (final m in kicked) {
            try {
              m.socket.close(4003, 'Banned by admin');
            } catch (_) {}
            room.members.remove(m);
          }
          if (kicked.isNotEmpty) room.broadcastRoster();
        }
      }
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/users/set-role') {
      final body = await _readJsonBody(req);
      final target = (body['username'] as String? ?? '').trim();
      final role = body['role'] == 'admin' ? 'admin' : 'user';
      _db.execute('UPDATE users SET role = ? WHERE username = ?', [role, target]);
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/rooms/close') {
      final body = await _readJsonBody(req);
      final code = (body['code'] as String? ?? '').trim();
      final room = _rooms.remove(code);
      if (room != null) {
        room.broadcast({
          'type': 'system_notice',
          'text': '🛑 该画室已被管理员关闭',
        });
        for (final m in List<_RoomMember>.from(room.members)) {
          try {
            await m.socket.close(4000, 'Closed by admin');
          } catch (_) {}
        }
      }
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/broadcast') {
      final body = await _readJsonBody(req);
      final text = (body['text'] as String? ?? '').trim();
      if (text.isEmpty) {
        await _sendJson(req.response, 400, {'error': '公告内容不能为空'});
        return;
      }
      for (final room in _rooms.values) {
        room.broadcast({
          'type': 'system_notice',
          'text': '📢 管理员公告：$text',
        });
      }
      await _sendJson(req.response, 200, {'ok': true, 'roomsNotified': _rooms.length});
      return;
    }

    if (req.method == 'GET' && path == '/api/admin/words') {
      final rows = _db.select(
        'SELECT id, word, category, created_at FROM word_bank ORDER BY id DESC',
      );
      await _sendJson(req.response, 200, {
        'words': [
          for (final r in rows)
            {
              'id': r['id'],
              'word': r['word'],
              'category': r['category'],
            },
        ],
      });
      return;
    }

    if (req.method == 'POST' && path == '/api/admin/words') {
      final body = await _readJsonBody(req);
      final word = (body['word'] as String? ?? '').trim();
      final category = (body['category'] as String? ?? '自定义').trim();
      if (word.isEmpty) {
        await _sendJson(req.response, 400, {'error': '词语不能为空'});
        return;
      }
      _db.execute(
        'INSERT OR REPLACE INTO word_bank (word, category, created_at) VALUES (?, ?, ?)',
        [word, category.isEmpty ? '自定义' : category, DateTime.now().millisecondsSinceEpoch],
      );
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    if (req.method == 'DELETE' && path == '/api/admin/words') {
      final id = int.tryParse(req.uri.queryParameters['id'] ?? '');
      if (id == null) {
        await _sendJson(req.response, 400, {'error': '缺少词条 id'});
        return;
      }
      _db.execute('DELETE FROM word_bank WHERE id = ?', [id]);
      await _sendJson(req.response, 200, {'ok': true});
      return;
    }

    await _sendJson(req.response, 404, {'error': 'Not Found'});
  }

  Future<void> _handleWebSocket(HttpRequest req) async {
    final code = (req.uri.queryParameters['room'] ?? '').trim();
    final token = req.uri.queryParameters['token'];
    final password = (req.uri.queryParameters['password'] ?? '').trim();
    final user = _authenticate(token);
    final room = _rooms[code];
    if (user == null || room == null) {
      req.response.statusCode = HttpStatus.forbidden;
      await req.response.close();
      return;
    }
    if (room.hasPassword &&
        room.password != password &&
        user['username'] != room.hostUsername) {
      req.response.statusCode = HttpStatus.forbidden;
      await req.response.close();
      return;
    }
    if (room.members.length >= room.maxPlayers) {
      req.response.statusCode = HttpStatus.conflict;
      await req.response.close();
      return;
    }

    final ws = await WebSocketTransformer.upgrade(req);
    final isHost = user['username'] == room.hostUsername &&
        !room.members.any((m) => m.isHost);
    final memberId = isHost ? 1 : (++room.nextPlayerId);
    final member = _RoomMember(
      id: memberId,
      username: user['username'] as String,
      nickname: user['nickname'] as String,
      isHost: isHost,
      socket: ws,
    )
      ..score = room.scoreSnapshots[user['username']] ?? 0;
    room.members.add(member);

    ws.add(jsonEncode({
      'type': 'welcome',
      'selfId': memberId,
      'isHost': isHost,
      'roomCode': code,
      'roomMode': room.roomMode,
      'hostOnlyDraw': room.hostOnlyDraw,
    }));
    if (room.currentMarks.isNotEmpty) {
      ws.add(jsonEncode({
        'type': 'sync_marks',
        'marks': room.currentMarks,
      }));
    }
    room.broadcastRoster();

    ws.listen(
      (raw) {
        if (raw is! String) return;
        try {
          final msg = jsonDecode(raw);
          if (msg is! Map<String, dynamic>) return;
          msg['senderId'] = member.id;
          final type = msg['type'] as String?;
          if (type == 'stroke') {
            final mark = msg['mark'];
            if (mark is Map<String, dynamic>) {
              room.currentMarks.add(mark);
            }
          } else if (type == 'clear') {
            room.currentMarks.clear();
          } else if (type == 'choosing' || type == 'start_match') {
            room.currentMarks.clear();
            room.skipVotes.clear();
            room.restartVotes.clear();
            room.phase = type == 'choosing' ? 'choosing' : 'drawing';
          } else if (type == 'toggle_host_only_draw' && member.isHost) {
            room.hostOnlyDraw = msg['enabled'] == true;
            room.broadcast({
              'type': 'host_only_draw',
              'enabled': room.hostOnlyDraw,
            });
            room.broadcast({
              'type': 'system_notice',
              'text': room.hostOnlyDraw
                  ? '🎨 房主开启了「仅房主可画」模式'
                  : '🎨 房主关闭了「仅房主可画」模式',
            });
            return;
          } else if (type == 'vote_restart') {
            room.restartVotes.add(member.id);
            final needed = (room.members.length / 2).ceil().clamp(1, 8);
            if (room.restartVotes.length >= needed) {
              room.restartVotes.clear();
              room.broadcast({'type': 'restart_approved'});
            } else {
              room.broadcast({
                'type': 'system_notice',
                'text': '🔄 ${member.nickname} 投票重开本局（${room.restartVotes.length}/$needed）',
              });
            }
            return;
          } else if (type == 'vote_kick') {
            final targetId = (msg['targetId'] as num?)?.toInt();
            if (targetId == null || targetId == member.id) return;
            final target =
                room.members.where((m) => m.id == targetId).firstOrNull;
            if (target == null || target.isHost) return;
            final votes = room.kickVotes.putIfAbsent(targetId, () => <int>{});
            votes.add(member.id);
            final eligible = (room.members.length - 1).clamp(1, 8);
            final needed = (eligible * 0.7).ceil().clamp(1, 8);
            if (votes.length >= needed) {
              room.kickVotes.remove(targetId);
              room.members.remove(target);
              try {
                target.socket.close(4004, 'Voted out');
              } catch (_) {}
              room.broadcast({
                'type': 'system_notice',
                'text': '🚪 ${target.nickname} 已被投票移出房间',
              });
              room.broadcastRoster();
            } else {
              room.broadcast({
                'type': 'system_notice',
                'text': '⚠️ ${member.nickname} 发起投票踢出 ${target.nickname}（${votes.length}/$needed）',
              });
            }
            return;
          } else if (type == 'vote_skip') {
            room.skipVotes.add(member.id);
            final needed = ((room.members.length - 1) / 2).ceil().clamp(1, 8);
            if (room.skipVotes.length >= needed) {
              room.skipVotes.clear();
              room.broadcast({'type': 'skip_approved'});
            } else {
              room.broadcast({
                'type': 'system_notice',
                'text': '🗳️ ${member.nickname} 投票跳过本轮（${room.skipVotes.length}/$needed）',
              });
            }
            return;
          } else if (type == 'send_flower') {
            final toUser = (msg['toUsername'] as String?) ?? '';
            if (toUser.isNotEmpty) {
              _db.execute(
                'UPDATE users SET flowers_received = flowers_received + 1 WHERE username = ?',
                [toUser],
              );
            }
            room.broadcast({
              'type': 'system_notice',
              'text': '🌸 ${member.nickname} 给画师送出了一朵小红花！',
            });
            return;
          } else if (type == 'roster' && member.isHost) {
            final rawPlayers = (msg['players'] as List?) ?? const [];
            for (final item in rawPlayers.whereType<Map<String, dynamic>>()) {
              final pid = (item['id'] as num?)?.toInt();
              final target = room.members.where((m) => m.id == pid).firstOrNull;
              if (target != null) {
                target.score = (item['score'] as num?)?.toInt() ?? target.score;
                target.hasGuessed =
                    (item['hasGuessed'] as bool?) ?? target.hasGuessed;
                room.scoreSnapshots[target.username] = target.score;
              }
            }
          } else if (type == 'results' && member.isHost) {
            room.phase = 'results';
            for (final m in room.members) {
              if (m.score > 0 && !m.username.startsWith('guest_')) {
                _db.execute(
                  'UPDATE users SET total_score = total_score + ? WHERE username = ?',
                  [m.score, m.username],
                );
              }
            }
            final sorted = List<_RoomMember>.from(room.members)
              ..sort((a, b) => b.score.compareTo(a.score));
            final winner = sorted.isNotEmpty ? sorted.first.nickname : '';
            _db.execute(
              'INSERT INTO match_logs (room_code, title, player_count, winner, created_at) VALUES (?, ?, ?, ?, ?)',
              [
                room.code,
                room.title,
                room.members.length,
                winner,
                DateTime.now().millisecondsSinceEpoch,
              ],
            );
          }
          room.broadcast(msg, excludeId: member.id);
        } catch (_) {}
      },
      onDone: () {
        room.scoreSnapshots[member.username] = member.score;
        room.members.removeWhere((m) => m.id == member.id);
        if (room.members.isEmpty) {
          _rooms.remove(code);
        } else {
          room.broadcastRoster();
        }
      },
      onError: (_) {
        room.scoreSnapshots[member.username] = member.score;
        room.members.removeWhere((m) => m.id == member.id);
        room.broadcastRoster();
      },
    );
  }

  Future<void> _serveStatic(HttpRequest req) async {
    if (!webBuildDir.existsSync()) {
      req.response.statusCode = HttpStatus.ok;
      req.response.headers.contentType = ContentType.html;
      req.response.write(
        '<h1>MoewDoodle Cloud Server Running</h1>'
        '<p>Run <code>flutter build web</code> to serve the web app.</p>',
      );
      await req.response.close();
      return;
    }

    final rel = req.uri.path == '/' ? '/index.html' : req.uri.path;
    final target = File('${webBuildDir.path}$rel');
    final file = target.existsSync()
        ? target
        : File('${webBuildDir.path}/index.html');
    final ext = file.path.split('.').last.toLowerCase();
    req.response.headers.contentType = switch (ext) {
      'html' => ContentType.html,
      'js' || 'mjs' => ContentType('application', 'javascript', charset: 'utf-8'),
      'css' => ContentType('text', 'css', charset: 'utf-8'),
      'json' => ContentType.json,
      'png' => ContentType('image', 'png'),
      'jpg' || 'jpeg' => ContentType('image', 'jpeg'),
      'svg' => ContentType('image', 'svg+xml'),
      'wasm' => ContentType('application', 'wasm'),
      _ => ContentType.binary,
    };
    await req.response.addStream(file.openRead());
    await req.response.close();
  }
}

Future<void> main(List<String> args) async {
  final port = int.tryParse(Platform.environment['PORT'] ?? '') ?? 8080;
  final dbPath =
      Platform.environment['DB_PATH'] ?? 'server/data/moewdoodle.db';
  final server = MoewDoodleCloudServer(
    dbPath: dbPath,
    webBuildDir: Directory('build/web'),
  );
  final boundPort = await server.start(port: port);
  stdout.writeln(
    '☁️ MoewDoodle Cloud Server listening on http://127.0.0.1:$boundPort (DB: $dbPath)',
  );
}
