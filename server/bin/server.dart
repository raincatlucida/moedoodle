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
  });

  final String code;
  final String title;
  final String hostUsername;
  int maxPlayers;
  int rounds;
  int drawSeconds;
  String category;
  String phase = 'lobby';
  int nextPlayerId = 1;
  final List<_RoomMember> members = [];

  Map<String, dynamic> toSummaryJson() => {
        'code': code,
        'title': title,
        'host': hostUsername,
        'playerCount': members.length,
        'maxPlayers': maxPlayers,
        'rounds': rounds,
        'drawSeconds': drawSeconds,
        'category': category,
        'phase': phase,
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
        created_at INTEGER NOT NULL
      );
    ''');
    _db.execute('''
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    ''');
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
      SELECT u.username, u.nickname
      FROM sessions s
      JOIN users u ON u.username = s.username
      WHERE s.token = ?
      LIMIT 1
      ''',
      [token],
    );
    if (rows.isEmpty) return null;
    final row = rows.first;
    return {
      'username': row['username'] as String,
      'nickname': row['nickname'] as String,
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
    res.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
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
    res.headers.contentType = ContentType.json;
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
        final salt = _randomHex(16);
        final hash = _hashPassword(password, salt);
        final now = DateTime.now().millisecondsSinceEpoch;
        _db.execute(
          'INSERT INTO users (username, nickname, salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
          [username, nickname, salt, hash, now],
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
        });
        return;
      }

      if (req.method == 'POST' && path == '/api/auth/login') {
        final body = await _readJsonBody(req);
        final username = (body['username'] as String? ?? '').trim();
        final password = (body['password'] as String? ?? '');
        final rows = _db.select(
          'SELECT username, nickname, salt, password_hash FROM users WHERE username = ? LIMIT 1',
          [username],
        );
        if (rows.isEmpty) {
          await _sendJson(req.response, 401, {'error': '用户名或密码错误'});
          return;
        }
        final row = rows.first;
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

      await _sendJson(req.response, 404, {'error': 'Not Found'});
    } catch (e) {
      await _sendJson(req.response, 500, {'error': '服务器异常：$e'});
    }
  }

  Future<void> _handleWebSocket(HttpRequest req) async {
    final code = (req.uri.queryParameters['room'] ?? '').trim();
    final token = req.uri.queryParameters['token'];
    final user = _authenticate(token);
    final room = _rooms[code];
    if (user == null || room == null) {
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
    );
    room.members.add(member);

    ws.add(jsonEncode({
      'type': 'welcome',
      'selfId': memberId,
      'isHost': isHost,
      'roomCode': code,
    }));
    room.broadcastRoster();

    ws.listen(
      (raw) {
        if (raw is! String) return;
        try {
          final msg = jsonDecode(raw);
          if (msg is! Map<String, dynamic>) return;
          msg['senderId'] = member.id;
          final type = msg['type'] as String?;
          if (type == 'roster' && member.isHost) {
            final rawPlayers = (msg['players'] as List?) ?? const [];
            for (final item in rawPlayers.whereType<Map<String, dynamic>>()) {
              final pid = (item['id'] as num?)?.toInt();
              final target = room.members.where((m) => m.id == pid).firstOrNull;
              if (target != null) {
                target.score = (item['score'] as num?)?.toInt() ?? target.score;
                target.hasGuessed =
                    (item['hasGuessed'] as bool?) ?? target.hasGuessed;
              }
            }
          }
          room.broadcast(msg, excludeId: member.id);
        } catch (_) {}
      },
      onDone: () {
        room.members.removeWhere((m) => m.id == member.id);
        if (room.members.isEmpty) {
          _rooms.remove(code);
        } else {
          room.broadcastRoster();
        }
      },
      onError: (_) {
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

    var rel = req.uri.path == '/' ? '/index.html' : req.uri.path;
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
  final server = MoewDoodleCloudServer(
    dbPath: 'server/data/moewdoodle.db',
    webBuildDir: Directory('build/web'),
  );
  final boundPort = await server.start(port: port);
  stdout.writeln('☁️ MoewDoodle Cloud Server listening on http://127.0.0.1:$boundPort');
}
