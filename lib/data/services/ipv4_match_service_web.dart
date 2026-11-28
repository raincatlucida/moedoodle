import 'dart:async';

class Ipv4Endpoint {
  const Ipv4Endpoint({required this.host, required this.port});

  final String host;
  final int port;

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is Ipv4Endpoint &&
        other.runtimeType == runtimeType &&
        other.host == host &&
        other.port == port;
  }

  @override
  int get hashCode => Object.hash(host, port);

  @override
  String toString() => '$host:$port';
}

class Ipv4MatchService {
  final _messageController = StreamController<Map<String, dynamic>>.broadcast();
  Stream<Map<String, dynamic>> get messages => _messageController.stream;

  final _disconnectController = StreamController<int>.broadcast();
  Stream<int> get clientDisconnected => _disconnectController.stream;

  final _serverDisconnectController = StreamController<void>.broadcast();
  Stream<void> get serverDisconnected => _serverDisconnectController.stream;

  bool _isHosting = false;
  bool _isConnected = false;

  bool get isHosting => _isHosting;
  bool get isConnected => _isConnected;

  static bool isValidIpv4(String raw) {
    final trimmed = raw.trim();
    final parts = trimmed.split('.');
    if (parts.length != 4) return false;
    for (final part in parts) {
      if (part.isEmpty || part.length > 3) return false;
      final value = int.tryParse(part);
      if (value == null || value < 0 || value > 255) return false;
      if (part.length > 1 && part.startsWith('0')) return false;
    }
    return true;
  }

  static Ipv4Endpoint? parseIpv4Endpoint(String raw, {int defaultPort = 7777}) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty || trimmed.contains('[') || trimmed.contains(']')) {
      return null;
    }
    final colonIndex = trimmed.indexOf(':');
    if (colonIndex < 0) {
      if (!isValidIpv4(trimmed)) return null;
      return Ipv4Endpoint(host: trimmed, port: defaultPort.clamp(1024, 65535));
    }
    if (trimmed.indexOf(':', colonIndex + 1) >= 0) return null;
    final host = trimmed.substring(0, colonIndex).trim();
    final port = int.tryParse(trimmed.substring(colonIndex + 1).trim());
    if (!isValidIpv4(host) || port == null || port < 1024 || port > 65535) {
      return null;
    }
    return Ipv4Endpoint(host: host, port: port);
  }

  Future<List<String>> localIpv4Addresses() async => const ['127.0.0.1'];

  Future<void> host(int port) async {
    _isHosting = true;
    _isConnected = true;
  }

  Future<void> join(Ipv4Endpoint endpoint) async {
    _isHosting = false;
    _isConnected = true;
  }

  void send(Map<String, dynamic> payload) {
    if (_isHosting && payload['type'] == 'hello') {
      _messageController.add({...payload, 'senderId': 2});
    }
  }

  void sendTo(int clientId, Map<String, dynamic> payload) {}
  void sendToAllExcept(int excludedClientId, Map<String, dynamic> payload) {}

  Future<void> disconnect() async {
    _isHosting = false;
    _isConnected = false;
  }

  Future<void> dispose() async {
    await disconnect();
    await _messageController.close();
    await _disconnectController.close();
    await _serverDisconnectController.close();
  }
}
