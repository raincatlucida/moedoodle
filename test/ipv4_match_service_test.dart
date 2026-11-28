import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';

Future<int> _reservePort() async {
  for (var i = 0; i < 10; i++) {
    final socket = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    final port = socket.port;
    await socket.close();
    if (port >= 1024 && port <= 65535) {
      return port;
    }
  }
  return 17777;
}

void main() {
  group('Ipv4MatchService validation & address enumeration', () {
    test('isValidIpv4 accepts strict IPv4 and rejects invalid/IPv6/lenient inputs',
        () {
      expect(Ipv4MatchService.isValidIpv4('0.0.0.0'), isTrue);
      expect(Ipv4MatchService.isValidIpv4('127.0.0.1'), isTrue);
      expect(Ipv4MatchService.isValidIpv4('192.168.1.255'), isTrue);
      expect(Ipv4MatchService.isValidIpv4(' 10.0.0.1 '), isTrue);

      for (final bad in const [
        '',
        '256.0.0.1',
        '1.2.3',
        '1.2.3.4.5',
        '192.168.01.1',
        '192.168.+1.1',
        '192.168.-0.1',
        '192.168. 1.1',
        '::1',
        '240e::1',
        'fe80::1%en0',
        '::ffff:127.0.0.1',
        'localhost',
      ]) {
        expect(Ipv4MatchService.isValidIpv4(bad), isFalse, reason: 'bad=$bad');
      }
    });

    test('parseIpv4Endpoint handles defaults, boundaries, equality, and rejects bad ports',
        () {
      expect(
        Ipv4MatchService.parseIpv4Endpoint('127.0.0.1'),
        const Ipv4Endpoint(host: '127.0.0.1', port: 7777),
      );
      expect(
        Ipv4MatchService.parseIpv4Endpoint('127.0.0.1', defaultPort: 80),
        const Ipv4Endpoint(host: '127.0.0.1', port: 1024),
      );
      expect(
        Ipv4MatchService.parseIpv4Endpoint('127.0.0.1', defaultPort: 70000),
        const Ipv4Endpoint(host: '127.0.0.1', port: 65535),
      );
      expect(
        Ipv4MatchService.parseIpv4Endpoint('192.168.1.10:1024'),
        const Ipv4Endpoint(host: '192.168.1.10', port: 1024),
      );
      expect(
        Ipv4MatchService.parseIpv4Endpoint('192.168.1.10:65535'),
        const Ipv4Endpoint(host: '192.168.1.10', port: 65535),
      );
      expect(
        const Ipv4Endpoint(host: '127.0.0.1', port: 7777).hashCode,
        const Ipv4Endpoint(host: '127.0.0.1', port: 7777).hashCode,
      );
      expect(
        const Ipv4Endpoint(host: '127.0.0.1', port: 7777).toString(),
        '127.0.0.1:7777',
      );

      for (final bad in const [
        '127.0.0.1:1023',
        '127.0.0.1:65536',
        '127.0.0.1:0',
        '127.0.0.1:',
        '127.0.0.1:+7777',
        '127.0.0.1:07777',
        '127.0.0.1:abc',
        '[::1]:7777',
        'localhost:7777',
      ]) {
        expect(
          Ipv4MatchService.parseIpv4Endpoint(bad),
          isNull,
          reason: 'bad=$bad',
        );
      }
    });

    test('localIpv4Addresses returns non-empty list of valid IPv4 addresses',
        () async {
      final service = Ipv4MatchService();
      addTearDown(service.dispose);
      final addrs = await service.localIpv4Addresses();
      expect(addrs, isNotEmpty);
      for (final addr in addrs) {
        expect(Ipv4MatchService.isValidIpv4(addr), isTrue);
      }
    });
  });

  group('Ipv4MatchService loopback protocol', () {
    test('host + 3 clients, senderId anti-spoofing, and broadcast send',
        () async {
      final port = await _reservePort();
      final host = Ipv4MatchService();
      final clients = List.generate(3, (_) => Ipv4MatchService());
      addTearDown(() async {
        for (final c in clients) {
          await c.dispose();
        }
        await host.dispose();
      });

      await host.host(port);
      expect(host.isHosting, isTrue);
      expect(host.isConnected, isTrue);
      expect(host.boundPort, port);

      final hostMsgs = <Map<String, dynamic>>[];
      final hostSub = host.messages.listen(hostMsgs.add);
      addTearDown(hostSub.cancel);

      final clientQueues = clients
          .map((c) => <Map<String, dynamic>>[])
          .toList(growable: false);
      for (var i = 0; i < clients.length; i++) {
        final sub = clients[i].messages.listen(clientQueues[i].add);
        addTearDown(sub.cancel);
        await clients[i].join(Ipv4Endpoint(host: '127.0.0.1', port: port));
        expect(clients[i].isConnected, isTrue);
        expect(clients[i].isHosting, isFalse);
      }

      // Wait until host tracks all 3 clients by sending hellos with spoofed senderId.
      for (var i = 0; i < clients.length; i++) {
        await clients[i].send({'type': 'hello', 'senderId': 1, 'idx': i});
      }

      await expectLater(
        Future<void>(() async {
          while (hostMsgs.length < 3 || host.connectedClientIds.length < 3) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );

      expect(host.connectedClientIds.length, 3);
      for (final msg in hostMsgs) {
        expect(msg['senderId'], isNot(1));
        expect(host.connectedClientIds, contains(msg['senderId']));
      }

      await host.send({'type': 'broadcast', 'value': 42});
      for (var i = 0; i < clients.length; i++) {
        await expectLater(
          Future<void>(() async {
            while (clientQueues[i].isEmpty) {
              await Future<void>.delayed(const Duration(milliseconds: 10));
            }
          }).timeout(const Duration(seconds: 3)),
          completes,
        );
        expect(clientQueues[i].first['type'], 'broadcast');
        expect(clientQueues[i].first['value'], 42);
      }
    });

    test('sendTo delivers privately without leaking to other clients', () async {
      final port = await _reservePort();
      final host = Ipv4MatchService();
      final clients = List.generate(3, (_) => Ipv4MatchService());
      addTearDown(() async {
        for (final c in clients) {
          await c.dispose();
        }
        await host.dispose();
      });

      await host.host(port);
      final hostMsgs = <Map<String, dynamic>>[];
      final hostSub = host.messages.listen(hostMsgs.add);
      addTearDown(hostSub.cancel);

      final clientQueues = clients
          .map((c) => <Map<String, dynamic>>[])
          .toList(growable: false);
      for (var i = 0; i < clients.length; i++) {
        final sub = clients[i].messages.listen(clientQueues[i].add);
        addTearDown(sub.cancel);
        await clients[i].join(Ipv4Endpoint(host: '127.0.0.1', port: port));
        await clients[i].send({'type': 'identify', 'idx': i});
      }

      await expectLater(
        Future<void>(() async {
          while (hostMsgs.length < 3) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );

      final idByClientIndex = <int, int>{
        for (final m in hostMsgs) (m['idx'] as int): (m['senderId'] as int),
      };
      const targetIndex = 1;
      final targetId = idByClientIndex[targetIndex]!;

      await host.sendTo(targetId, {'type': 'private_word', 'word': '小猫'});
      await host.send({'type': 'barrier'});

      for (var i = 0; i < clients.length; i++) {
        final expectedCount = i == targetIndex ? 2 : 1;
        await expectLater(
          Future<void>(() async {
            while (clientQueues[i].length < expectedCount) {
              await Future<void>.delayed(const Duration(milliseconds: 10));
            }
          }).timeout(const Duration(seconds: 3)),
          completes,
        );
      }

      expect(clientQueues[targetIndex].map((m) => m['type']).toList(), [
        'private_word',
        'barrier',
      ]);
      expect(clientQueues[targetIndex].first['word'], '小猫');
      expect(clientQueues[0].map((m) => m['type']).toList(), ['barrier']);
      expect(clientQueues[2].map((m) => m['type']).toList(), ['barrier']);

      // Unknown client ID and non-host sendTo are safe no-ops.
      await host.sendTo(999, {'type': 'noop'});
      await clients[0].sendTo(targetId, {'type': 'noop'});
    });

    test('sendToAllExcept relays to others without echoing back to sender',
        () async {
      final port = await _reservePort();
      final host = Ipv4MatchService();
      final clients = List.generate(3, (_) => Ipv4MatchService());
      addTearDown(() async {
        for (final c in clients) {
          await c.dispose();
        }
        await host.dispose();
      });

      await host.host(port);
      final hostMsgs = <Map<String, dynamic>>[];
      final hostSub = host.messages.listen(hostMsgs.add);
      addTearDown(hostSub.cancel);

      final clientQueues = clients
          .map((c) => <Map<String, dynamic>>[])
          .toList(growable: false);
      for (var i = 0; i < clients.length; i++) {
        final sub = clients[i].messages.listen(clientQueues[i].add);
        addTearDown(sub.cancel);
        await clients[i].join(Ipv4Endpoint(host: '127.0.0.1', port: port));
        await clients[i].send({'type': 'identify', 'idx': i});
      }

      await expectLater(
        Future<void>(() async {
          while (hostMsgs.length < 3) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );

      final idByClientIndex = <int, int>{
        for (final m in hostMsgs) (m['idx'] as int): (m['senderId'] as int),
      };
      const senderIndex = 2;
      final senderId = idByClientIndex[senderIndex]!;

      await host.sendToAllExcept(senderId, {'type': 'stroke', 'seq': 1});
      await host.sendTo(senderId, {'type': 'barrier'});

      for (var i = 0; i < clients.length; i++) {
        await expectLater(
          Future<void>(() async {
            while (clientQueues[i].isEmpty) {
              await Future<void>.delayed(const Duration(milliseconds: 10));
            }
          }).timeout(const Duration(seconds: 3)),
          completes,
        );
      }

      expect(clientQueues[senderIndex].map((m) => m['type']).toList(), [
        'barrier',
      ]);
      expect(clientQueues[0].first['type'], 'stroke');
      expect(clientQueues[1].first['type'], 'stroke');
    });

    test(
        'newline JSON framing handles split UTF-8 chunks, coalesced frames, and malformed inputs',
        () async {
      final port = await _reservePort();
      final host = Ipv4MatchService();
      addTearDown(host.dispose);
      await host.host(port);

      final received = <Map<String, dynamic>>[];
      final sub = host.messages.listen(received.add);
      addTearDown(sub.cancel);

      final raw = await Socket.connect('127.0.0.1', port);
      addTearDown(() async {
        try {
          raw.destroy();
        } catch (_) {}
      });

      // Split multi-byte UTF-8 JSON mid-character across two writes.
      final utf8Frame = utf8.encode('{"type":"chat","text":"喵朵朵🎨"}\n');
      final splitAt = utf8Frame.length - 4;
      raw.add(utf8Frame.sublist(0, splitAt));
      await raw.flush();
      raw.add(utf8Frame.sublist(splitAt));
      await raw.flush();

      // Coalesced frames in a single write.
      raw.add(utf8.encode('{"type":"a"}\n{"type":"b"}\n'));
      await raw.flush();

      // Malformed JSON, non-Map JSON, empty line, and invalid UTF-8 bytes.
      raw.add(utf8.encode('{bad json}\n[1,2,3]\n\n'));
      raw.add([0xFF, 0xFE, 0x0A]);
      raw.add(utf8.encode('{"type":"ok"}\n'));
      await raw.flush();

      await expectLater(
        Future<void>(() async {
          while (received.length < 4) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );

      expect(received[0]['type'], 'chat');
      expect(received[0]['text'], '喵朵朵🎨');
      expect(received[1]['type'], 'a');
      expect(received[2]['type'], 'b');
      expect(received[3]['type'], 'ok');
    });

    test(
        'serverDisconnected, clientDisconnected, broken-pipe safety, and concurrent sendTo',
        () async {
      final port = await _reservePort();
      final host = Ipv4MatchService();
      final healthyClient = Ipv4MatchService();
      addTearDown(() async {
        await healthyClient.dispose();
        await host.dispose();
      });

      await host.host(port);
      final hostDisconnectedIds = <int>[];
      final hostDisconnectSub =
          host.clientDisconnected.listen(hostDisconnectedIds.add);
      addTearDown(hostDisconnectSub.cancel);

      final hostMsgs = <Map<String, dynamic>>[];
      final hostMsgSub = host.messages.listen(hostMsgs.add);
      addTearDown(hostMsgSub.cancel);

      await healthyClient.join(Ipv4Endpoint(host: '127.0.0.1', port: port));
      await healthyClient.send({'type': 'healthy'});

      final rawDead = await Socket.connect('127.0.0.1', port);
      rawDead.write('{"type":"dead"}\n');
      await rawDead.flush();

      await expectLater(
        Future<void>(() async {
          while (hostMsgs.length < 2) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );

      final deadClientId = hostMsgs
          .firstWhere((m) => m['type'] == 'dead')['senderId'] as int;
      final healthyClientId = hostMsgs
          .firstWhere((m) => m['type'] == 'healthy')['senderId'] as int;

      // Abruptly destroy rawDead and verify host emits disconnect exactly once.
      rawDead.destroy();
      await expectLater(
        Future<void>(() async {
          while (hostDisconnectedIds.isEmpty) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(hostDisconnectedIds, [deadClientId]);

      // Sending to dead client or broadcasting does not throw.
      await host.sendTo(deadClientId, {'type': 'ghost'});
      await host.sendToAllExcept(healthyClientId, {'type': 'ghost2'});
      await host.send({'type': 'still_alive'});

      // 20 concurrent sendTo calls on healthy client arrive intact in order.
      final healthyReceived = <Map<String, dynamic>>[];
      final healthySub = healthyClient.messages.listen(healthyReceived.add);
      addTearDown(healthySub.cancel);

      await Future.wait(
        List.generate(
          20,
          (i) => host.sendTo(healthyClientId, {'type': 'seq', 'seq': i}),
        ),
      );

      await expectLater(
        Future<void>(() async {
          while (healthyReceived.where((m) => m['type'] == 'seq').length < 20) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );

      final seqs = healthyReceived
          .where((m) => m['type'] == 'seq')
          .map((m) => m['seq'] as int)
          .toList();
      expect(seqs, List.generate(20, (i) => i));

      // Host disconnects -> healthy client receives serverDisconnected once.
      var serverDisconnectCount = 0;
      final serverDiscSub =
          healthyClient.serverDisconnected.listen((_) => serverDisconnectCount++);
      addTearDown(serverDiscSub.cancel);

      await host.disconnect();
      await expectLater(
        Future<void>(() async {
          while (serverDisconnectCount < 1 || healthyClient.isConnected) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(serverDisconnectCount, 1);
      expect(healthyClient.isConnected, isFalse);
    });

    test(
        'disconnect does not emit spurious events, allows reconnect, and rejects duplicate port bind',
        () async {
      final port1 = await _reservePort();
      final host = Ipv4MatchService();
      final client = Ipv4MatchService();
      final competingHost = Ipv4MatchService();
      addTearDown(() async {
        await competingHost.dispose();
        await client.dispose();
        await host.dispose();
      });

      var hostDisconnectCount = 0;
      var clientServerDisconnectCount = 0;
      final s1 = host.clientDisconnected.listen((_) => hostDisconnectCount++);
      final s2 = client.serverDisconnected
          .listen((_) => clientServerDisconnectCount++);
      addTearDown(s1.cancel);
      addTearDown(s2.cancel);

      await host.host(port1);
      await expectLater(
        competingHost.host(port1),
        throwsA(isA<SocketException>()),
      );
      expect(competingHost.isHosting, isFalse);
      expect(competingHost.isConnected, isFalse);

      // 1. Client's own disconnect() does not emit serverDisconnected.
      await client.join(Ipv4Endpoint(host: '127.0.0.1', port: port1));
      await expectLater(
        Future<void>(() async {
          while (host.connectedClientIds.length != 1) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );
      await client.disconnect();
      await expectLater(
        Future<void>(() async {
          while (host.connectedClientIds.isNotEmpty) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );
      expect(clientServerDisconnectCount, 0);

      // 2. Host's own disconnect() does not emit clientDisconnected (while client gets serverDisconnected once).
      await client.join(Ipv4Endpoint(host: '127.0.0.1', port: port1));
      await expectLater(
        Future<void>(() async {
          while (host.connectedClientIds.isEmpty) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );
      final beforeHostDisconnect = hostDisconnectCount;
      await host.disconnect();
      await expectLater(
        Future<void>(() async {
          while (clientServerDisconnectCount < 1 || client.isConnected) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(hostDisconnectCount, beforeHostDisconnect);
      expect(clientServerDisconnectCount, 1);

      // Re-host and re-join on the same instances.
      final port2 = await _reservePort();
      await host.host(port2);
      await client.join(Ipv4Endpoint(host: '127.0.0.1', port: port2));
      await expectLater(
        Future<void>(() async {
          while (host.connectedClientIds.isEmpty) {
            await Future<void>.delayed(const Duration(milliseconds: 10));
          }
        }).timeout(const Duration(seconds: 3)),
        completes,
      );

      final msgFuture =
          client.messages.first.timeout(const Duration(seconds: 3));
      await host.send({'type': 'reconnected'});
      final msg = await msgFuture;
      expect(msg['type'], 'reconnected');

      // After dispose(), host() and join() throw StateError.
      await host.dispose();
      await expectLater(host.host(port2), throwsStateError);
      await expectLater(
        host.join(Ipv4Endpoint(host: '127.0.0.1', port: port2)),
        throwsStateError,
      );
    });

    test('join() + immediate dispose() leaves isConnected false with no leaked socket',
        () async {
      final port = await _reservePort();
      final remote = Ipv4MatchService();
      addTearDown(remote.dispose);
      await remote.host(port);

      // Case A: dispose() synchronously after join() call.
      final clientA = Ipv4MatchService();
      addTearDown(clientA.dispose);
      Object? errorA;
      final joinA = clientA
          .join(Ipv4Endpoint(host: '127.0.0.1', port: port))
          .catchError((Object e) {
        errorA = e;
      });
      await clientA.dispose();
      await joinA;
      expect(errorA, isA<StateError>());
      expect(clientA.isConnected, isFalse);
      expect(clientA.isHosting, isFalse);

      // Case B: dispose() after yielding a microtask while join() may be in flight.
      final clientB = Ipv4MatchService();
      addTearDown(clientB.dispose);
      Object? errorB;
      final joinB = clientB
          .join(Ipv4Endpoint(host: '127.0.0.1', port: port))
          .catchError((Object e) {
        errorB = e;
      });
      await Future<void>.delayed(Duration.zero);
      await clientB.dispose();
      await joinB;
      expect(errorB, isA<StateError>());
      expect(clientB.isConnected, isFalse);
      expect(clientB.isHosting, isFalse);
    });

    test(
        'join() + disconnect() + host() transitions cleanly without leaked client peer or spurious serverDisconnected',
        () async {
      final remotePort = await _reservePort();
      final localPort = await _reservePort();
      final remote = Ipv4MatchService();
      final svc = Ipv4MatchService();
      addTearDown(() async {
        await svc.dispose();
        await remote.dispose();
      });

      await remote.host(remotePort);
      var spuriousServerDisconnects = 0;
      final sub = svc.serverDisconnected.listen((_) {
        spuriousServerDisconnects++;
      });
      addTearDown(sub.cancel);

      final joinFut = svc.join(Ipv4Endpoint(host: '127.0.0.1', port: remotePort));
      await svc.disconnect();
      await svc.host(localPort);
      await joinFut.catchError((_) {});

      // Closing remote must not trigger serverDisconnected on hosting svc.
      await remote.dispose();
      await Future<void>.delayed(const Duration(milliseconds: 50));

      expect(svc.isHosting, isTrue);
      expect(svc.isConnected, isTrue);
      expect(svc.boundPort, localPort);
      expect(spuriousServerDisconnects, 0);
    });

    test(
        'concurrent host(p1) + host(p2) leaves only winning port bound and releases superseded port',
        () async {
      final p1 = await _reservePort();
      final p2 = await _reservePort();
      final svc = Ipv4MatchService();
      addTearDown(svc.dispose);

      await Future.wait([svc.host(p1), svc.host(p2)]);
      expect(svc.isHosting, isTrue);
      expect(svc.boundPort, p2);

      // Superseded p1 must be unbound and re-bindable.
      final probeP1 = await ServerSocket.bind(InternetAddress.anyIPv4, p1);
      await probeP1.close();

      // Winning p2 must still be actively bound.
      await expectLater(
        ServerSocket.bind(InternetAddress.anyIPv4, p2),
        throwsA(isA<SocketException>()),
      );

      // Also verify when host(p3) yields before host(p4) is invoked.
      final p3 = await _reservePort();
      final p4 = await _reservePort();
      final f3 = svc.host(p3);
      await Future<void>.delayed(Duration.zero);
      final f4 = svc.host(p4);
      await Future.wait([f3, f4]);

      expect(svc.isHosting, isTrue);
      expect(svc.boundPort, p4);
      final probeP3 = await ServerSocket.bind(InternetAddress.anyIPv4, p3);
      await probeP3.close();
      await expectLater(
        ServerSocket.bind(InternetAddress.anyIPv4, p4),
        throwsA(isA<SocketException>()),
      );
    });
  });
}
