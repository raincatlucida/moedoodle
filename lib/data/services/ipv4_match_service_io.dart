import 'dart:async';
import 'dart:convert';
import 'dart:io';

class Ipv4Endpoint {
  const Ipv4Endpoint({required this.host, required this.port});

  final String host;
  final int port;

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is Ipv4Endpoint && host == other.host && port == other.port;

  @override
  int get hashCode => Object.hash(host, port);

  @override
  String toString() => '$host:$port';
}

class _SocketPeer {
  _SocketPeer(this.socket);

  final Socket socket;
  StreamSubscription<String>? subscription;
  Future<void> _writeChain = Future<void>.value();
  bool closed = false;
  bool intentionalClose = false;

  Future<bool> writeAndFlush(String encoded) {
    final next = _writeChain.then((_) async {
      if (closed) return false;
      try {
        socket.write(encoded);
        await socket.flush();
        return true;
      } catch (_) {
        closed = true;
        return false;
      }
    });
    _writeChain = next.then<void>((_) {}, onError: (_) {});
    return next;
  }

  Future<void> destroy() async {
    closed = true;
    final sub = subscription;
    subscription = null;
    if (sub != null) {
      try {
        await sub.cancel();
      } catch (_) {}
    }
    try {
      socket.destroy();
    } catch (_) {}
  }
}

class Ipv4MatchService {
  static final RegExp _ipv4OctetPattern = RegExp(r'^(0|[1-9][0-9]{0,2})$');
  static final RegExp _portPattern = RegExp(r'^[1-9][0-9]{3,4}$');

  ServerSocket? _server;
  StreamSubscription<Socket>? _serverSub;
  final Map<int, _SocketPeer> _clients = {};
  int _nextClientId = 2;
  _SocketPeer? _clientPeer;
  bool _disposed = false;
  int _connectionEpoch = 0;
  Future<void> _lifecycleChain = Future<void>.value();
  Future<void>? _disposeFuture;

  final _messageController = StreamController<Map<String, dynamic>>.broadcast();
  Stream<Map<String, dynamic>> get messages => _messageController.stream;

  final _disconnectController = StreamController<int>.broadcast();
  Stream<int> get clientDisconnected => _disconnectController.stream;

  final _serverDisconnectController = StreamController<void>.broadcast();
  Stream<void> get serverDisconnected => _serverDisconnectController.stream;

  bool get isHosting => _server != null;
  bool get isConnected => _server != null || _clientPeer != null;
  int? get boundPort => _server?.port;
  List<int> get connectedClientIds => List.unmodifiable(_clients.keys);

  /// 严格校验 IPv4 地址（拒绝 IPv6、符号、空白与前导零）。
  static bool isValidIpv4(String raw) {
    final trimmed = raw.trim();
    final parts = trimmed.split('.');
    if (parts.length != 4) return false;
    for (final part in parts) {
      if (!_ipv4OctetPattern.hasMatch(part)) return false;
      final value = int.parse(part);
      if (value > 255) return false;
    }
    return true;
  }

  /// 解析 `IPv4` 或 `IPv4:端口`（端口范围 1024..65535）。
  static Ipv4Endpoint? parseIpv4Endpoint(String raw, {int defaultPort = 7777}) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty || trimmed.contains('[') || trimmed.contains(']')) {
      return null;
    }
    final colonIndex = trimmed.indexOf(':');
    if (colonIndex < 0) {
      if (!isValidIpv4(trimmed)) return null;
      return Ipv4Endpoint(
        host: trimmed,
        port: defaultPort.clamp(1024, 65535),
      );
    }
    // 拒绝多冒号（如 IPv6）。
    if (trimmed.indexOf(':', colonIndex + 1) >= 0) return null;
    final host = trimmed.substring(0, colonIndex).trim();
    final portStr = trimmed.substring(colonIndex + 1).trim();
    if (!isValidIpv4(host) || !_portPattern.hasMatch(portStr)) {
      return null;
    }
    final port = int.parse(portStr);
    if (port < 1024 || port > 65535) {
      return null;
    }
    return Ipv4Endpoint(host: host, port: port);
  }

  Future<List<String>> localIpv4Addresses() async {
    final result = <String>[];
    try {
      final interfaces = await NetworkInterface.list(
        type: InternetAddressType.IPv4,
        includeLoopback: false,
      );
      for (final iface in interfaces) {
        for (final addr in iface.addresses) {
          if (isValidIpv4(addr.address)) {
            result.add(addr.address);
          }
        }
      }
    } catch (_) {
      // 忽略网络接口枚举失败。
    }
    if (result.isEmpty) result.add('127.0.0.1');
    return result;
  }

  Future<T> _serializeLifecycle<T>(Future<T> Function() action) {
    final next = _lifecycleChain.then((_) => action());
    _lifecycleChain = next.then<void>((_) {}, onError: (_) {});
    return next;
  }

  Future<void> host(int port) {
    if (_disposed) {
      return Future<void>.error(StateError('Ipv4MatchService has been disposed'));
    }
    final epoch = ++_connectionEpoch;
    final safePort = port.clamp(1024, 65535);
    return _serializeLifecycle(() async {
      await _disconnectInternal(incrementEpoch: false);
      if (_disposed) {
        throw StateError('Ipv4MatchService has been disposed');
      }
      if (epoch != _connectionEpoch) return;

      final server = await ServerSocket.bind(InternetAddress.anyIPv4, safePort);
      if (_disposed || epoch != _connectionEpoch) {
        try {
          await server.close();
        } catch (_) {}
        if (_disposed) {
          throw StateError('Ipv4MatchService has been disposed');
        }
        return;
      }

      _nextClientId = 2;
      _server = server;
      _serverSub = server.listen((client) {
        unawaited(client.done.then<void>((_) {}, onError: (_) {}));
        if (_disposed ||
            epoch != _connectionEpoch ||
            !identical(_server, server)) {
          try {
            client.destroy();
          } catch (_) {}
          return;
        }
        final clientId = _nextClientId++;
        final peer = _SocketPeer(client);
        _clients[clientId] = peer;
        _listenPeer(
          peer,
          senderId: clientId,
          onClosed: () => unawaited(_dropClient(clientId, expectedPeer: peer)),
        );
      });
    });
  }

  Future<void> join(
    Ipv4Endpoint endpoint, {
    Duration timeout = const Duration(seconds: 6),
  }) {
    if (_disposed) {
      return Future<void>.error(StateError('Ipv4MatchService has been disposed'));
    }
    final epoch = ++_connectionEpoch;
    return _serializeLifecycle(() async {
      await _disconnectInternal(incrementEpoch: false);
      if (_disposed) {
        throw StateError('Ipv4MatchService has been disposed');
      }
      if (epoch != _connectionEpoch) return;

      final socket = await Socket.connect(
        endpoint.host,
        endpoint.port,
        timeout: timeout,
      );
      unawaited(socket.done.then<void>((_) {}, onError: (_) {}));
      if (_disposed || epoch != _connectionEpoch) {
        try {
          socket.destroy();
        } catch (_) {}
        if (_disposed) {
          throw StateError('Ipv4MatchService has been disposed');
        }
        return;
      }

      final peer = _SocketPeer(socket);
      _clientPeer = peer;
      _listenPeer(
        peer,
        onClosed: () => unawaited(_handleServerDisconnect(expectedPeer: peer)),
      );
    });
  }

  Future<void> send(Map<String, dynamic> payload) async {
    if (_disposed || !isConnected) return;
    final encoded = '${jsonEncode(payload)}\n';
    if (_server != null) {
      final ids = _clients.keys.toList(growable: false);
      await Future.wait(ids.map((id) => _sendEncodedToClient(id, encoded)));
    } else {
      final clientPeer = _clientPeer;
      if (clientPeer != null) {
        await _sendEncodedToServer(clientPeer, encoded);
      }
    }
  }

  Future<void> sendTo(int clientId, Map<String, dynamic> payload) async {
    if (_disposed || _server == null) return;
    if (!_clients.containsKey(clientId)) return;
    final encoded = '${jsonEncode(payload)}\n';
    await _sendEncodedToClient(clientId, encoded);
  }

  Future<void> sendToAllExcept(
    int excludedClientId,
    Map<String, dynamic> payload,
  ) async {
    if (_disposed || _server == null) return;
    final encoded = '${jsonEncode(payload)}\n';
    final ids = _clients.keys
        .where((id) => id != excludedClientId)
        .toList(growable: false);
    await Future.wait(ids.map((id) => _sendEncodedToClient(id, encoded)));
  }

  Future<void> _sendEncodedToClient(int clientId, String encoded) async {
    final peer = _clients[clientId];
    if (peer == null) return;
    final ok = await peer.writeAndFlush(encoded);
    if (!ok) {
      await _dropClient(clientId, expectedPeer: peer);
    }
  }

  Future<void> _sendEncodedToServer(_SocketPeer peer, String encoded) async {
    final ok = await peer.writeAndFlush(encoded);
    if (!ok) {
      await _handleServerDisconnect(expectedPeer: peer);
    }
  }

  void _listenPeer(
    _SocketPeer peer, {
    int? senderId,
    required void Function() onClosed,
  }) {
    peer.subscription = peer.socket
        .cast<List<int>>()
        .transform(const Utf8Decoder(allowMalformed: true))
        .transform(const LineSplitter())
        .listen(
      (line) {
        if (line.trim().isEmpty) return;
        try {
          final decoded = jsonDecode(line);
          if (decoded is Map<String, dynamic>) {
            if (senderId != null) {
              decoded['senderId'] = senderId;
            }
            if (!_disposed && !_messageController.isClosed) {
              _messageController.add(decoded);
            }
          }
        } catch (_) {
          // 忽略格式错误数据包。
        }
      },
      onDone: onClosed,
      onError: (_) => onClosed(),
      cancelOnError: true,
    );
  }

  Future<void> _dropClient(int clientId, {_SocketPeer? expectedPeer}) async {
    final peer = _clients[clientId];
    if (peer == null) return;
    if (expectedPeer != null && !identical(peer, expectedPeer)) return;
    _clients.remove(clientId);
    await peer.destroy();
    final notify =
        !peer.intentionalClose && !_disposed && !_disconnectController.isClosed;
    if (notify) {
      _disconnectController.add(clientId);
    }
  }

  Future<void> _handleServerDisconnect({_SocketPeer? expectedPeer}) async {
    final peer = _clientPeer;
    if (peer == null) return;
    if (expectedPeer != null && !identical(peer, expectedPeer)) return;
    _clientPeer = null;
    await peer.destroy();
    final notify = !peer.intentionalClose &&
        !_disposed &&
        !_serverDisconnectController.isClosed;
    if (notify) {
      _serverDisconnectController.add(null);
    }
  }

  Future<void> Function() _beginDisconnectSync({required bool incrementEpoch}) {
    if (incrementEpoch) {
      _connectionEpoch++;
    }
    final serverSub = _serverSub;
    _serverSub = null;
    final server = _server;
    _server = null;
    final peers = _clients.values.toList(growable: false);
    _clients.clear();
    for (final peer in peers) {
      peer.intentionalClose = true;
      peer.closed = true;
    }
    final clientPeer = _clientPeer;
    _clientPeer = null;
    if (clientPeer != null) {
      clientPeer.intentionalClose = true;
      clientPeer.closed = true;
    }
    _nextClientId = 2;

    return () async {
      await serverSub?.cancel();
      if (server != null) {
        try {
          await server.close();
        } catch (_) {}
      }
      for (final peer in peers) {
        await peer.destroy();
      }
      if (clientPeer != null) {
        await clientPeer.destroy();
      }
    };
  }

  Future<void> _disconnectInternal({required bool incrementEpoch}) {
    final cleanup = _beginDisconnectSync(incrementEpoch: incrementEpoch);
    return cleanup();
  }

  Future<void> disconnect() {
    final cleanup = _beginDisconnectSync(incrementEpoch: true);
    return _serializeLifecycle(cleanup);
  }

  Future<void> dispose() {
    return _disposeFuture ??= _disposeInternal();
  }

  Future<void> _disposeInternal() async {
    _disposed = true;
    final cleanup = _beginDisconnectSync(incrementEpoch: true);
    await cleanup();
    if (!_messageController.isClosed) {
      await _messageController.close();
    }
    if (!_disconnectController.isClosed) {
      await _disconnectController.close();
    }
    if (!_serverDisconnectController.isClosed) {
      await _serverDisconnectController.close();
    }
  }
}
