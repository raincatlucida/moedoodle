import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';
import 'package:moewdoodle/domain/models/match_state.dart';
import 'package:moewdoodle/ui/core/app_theme.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';
import 'package:moewdoodle/ui/features/studio/views/dynamic_island_chat.dart';

import 'helpers/e2e_harness.dart';

void main() {
  // =========================================================================
  // F1 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F1 Boundary: Home, Carousel & Lifecycle', () {
    testWidgets('F1.B1 Compact mobile viewport renders HomePage without overflow',
        (tester) async {
      setCompactMobileViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      expect(tester.takeException(), isNull);
      expect(find.text('喵朵朵 · MoewDoodle'), findsOneWidget);
      expect(find.text('加入好友'), findsOneWidget);
      expect(find.text('自由试画'), findsOneWidget);
    });

    testWidgets(
        'F1.B2 12-second carousel timer advances artwork automatically',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await tester.runAsync(() async {
        await fixture.settingsRepo.save(
          const BrushSettingsData(reduceMotion: true),
        );
      });
      await pumpMoewDoodleApp(tester, fixture);

      final chipFinder = find.byType(ActionChip);
      final initial =
          ((tester.widget<ActionChip>(chipFinder).label) as Text).data;

      await tester.pump(const Duration(seconds: 12));
      await tester.pump();

      final advanced =
          ((tester.widget<ActionChip>(chipFinder).label) as Text).data;
      expect(advanced, isNot(equals(initial)));
      expect(AppTheme.artworks.any((a) => a.credit == advanced), isTrue);
    });

    testWidgets(
        'F1.B3 Rapidly tapping artwork chip 13 times wraps cleanly around 12 items',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await tester.runAsync(() async {
        await fixture.settingsRepo.save(
          const BrushSettingsData(reduceMotion: true),
        );
      });
      await pumpMoewDoodleApp(tester, fixture);

      final chipFinder = find.byType(ActionChip);
      final initial =
          ((tester.widget<ActionChip>(chipFinder).label) as Text).data;

      for (var i = 0; i < AppTheme.artworks.length; i++) {
        await tester.tap(chipFinder);
        await tester.pump();
      }
      final wrapped =
          ((tester.widget<ActionChip>(chipFinder).label) as Text).data;
      expect(wrapped, equals(initial));

      await tester.tap(chipFinder);
      await tester.pump();
      final thirteenth =
          ((tester.widget<ActionChip>(chipFinder).label) as Text).data;
      expect(thirteenth, isNot(equals(initial)));
    });

    testWidgets(
        'F1.B4 HomePage -> SoloPractice -> 返回主菜单 disposes timers cleanly',
        (tester) async {
      // Isolated lifecycle test verifying M4 StudioPage disposal fix.
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('单人抽题练习'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      expect(find.text('返回主菜单'), findsOneWidget);
      await tester.tap(find.text('返回主菜单'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      expect(find.text('喵朵朵 · MoewDoodle'), findsOneWidget);
    });

    testWidgets(
        'F1.B5 HomePage reloads persisted brush settings after returning from Studio',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();

      await tester.tap(find.text('XL'));
      await pumpRealAsync(tester);
      expect(find.text('粗细：22'), findsOneWidget);

      await tester.tap(find.text('返回主菜单'));
      await pumpRealAsync(tester);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();
      expect(find.text('粗细：22'), findsOneWidget);
    });
  });

  // =========================================================================
  // F2 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F2 Boundary: Settings & Schema Clamping', () {
    test('F2.B1 Corrupt JSON file falls back safely to default BrushSettingsData',
        () async {
      final fixture = await createManagedE2eFixture();
      final file = File(fixture.settingsFilePath);
      await file.parent.create(recursive: true);
      await file.writeAsString('{broken json ::: [');

      final loaded = await fixture.settingsRepo.load();
      expect(loaded.displayName, '小画家');
      expect(loaded.customPort, 7777);
      expect(loaded.brushStyleId, 0);
      expect(loaded.brushWidth, 7.0);
      expect(loaded.reduceMotion, isFalse);
      expect(loaded.soundEnabled, isTrue);
    });

    test(
        'F2.B2 BrushSettingsData.fromJson clamps out-of-range values and migrates legacy brush IDs',
        () {
      final lowClamped = BrushSettingsData.fromJson({
        'display_name': '   ',
        'custom_port': 1023,
        'brush_style_id': 2,
        'brush_width': 0.5,
      });
      expect(lowClamped.displayName, '小画家');
      expect(lowClamped.customPort, 1024);
      expect(lowClamped.brushStyleId, 0);
      expect(lowClamped.brushWidth, 2.0);

      final highClamped = BrushSettingsData.fromJson({
        'display_name': '  高画手  ',
        'custom_port': 70000,
        'brush_style_id': 99,
        'brush_width': 99.0,
      });
      expect(highClamped.displayName, '高画手');
      expect(highClamped.customPort, 65535);
      expect(highClamped.brushStyleId, 0);
      expect(highClamped.brushWidth, 32.0);
    });

    testWidgets(
        'F2.B3 Settings dialog clamps invalid ports and blank nickname safely',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('设置'));
      await tester.pumpAndSettle();

      await tester.enterText(find.widgetWithText(TextField, '昵称'), '   ');
      await tester.enterText(
        find.widgetWithText(TextField, '自定义联机端口 (1024–65535)'),
        '100',
      );
      await tester.tap(find.text('保存'));
      await pumpRealAsync(tester);

      expect(find.text('开画室（IPv4:1024）'), findsOneWidget);
      final loaded = await tester.runAsync(() => fixture.settingsRepo.load());
      expect(loaded!.displayName, '小画家');
      expect(loaded.customPort, 1024);
    });

    test('F2.B4 BrushSettingsData defaults soundEnabled=true and round-trips false',
        () async {
      const defaults = BrushSettingsData();
      expect(defaults.soundEnabled, isTrue);
      expect(defaults.reduceMotion, isFalse);

      final fixture = await createManagedE2eFixture(
        initialSettings: defaults.copyWith(soundEnabled: false),
      );
      final loaded = await fixture.settingsRepo.load();
      expect(loaded.soundEnabled, isFalse);
    });

    test('F2.B5 Loading missing settings file returns defaults without creating file',
        () async {
      final fixture = await createManagedE2eFixture();
      final loaded = await fixture.settingsRepo.load();
      expect(loaded.customPort, 7777);
      expect(await File(fixture.settingsFilePath).exists(), isFalse);
    });
  });

  // =========================================================================
  // F3 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F3 Boundary: IPv4 Validation & Network Errors', () {
    test('F3.B1 Rejects IPv6, leading zeros, invalid octets, and bad ports', () {
      const badHosts = [
        '',
        '::1',
        'fe80::1',
        '192.168.01.1',
        '256.0.0.1',
        '1.2.3',
        '1.2.3.4.5',
        'abc.def.ghi.jkl',
      ];
      for (final host in badHosts) {
        expect(Ipv4MatchService.isValidIpv4(host), isFalse, reason: host);
      }

      const badEndpoints = [
        '',
        '::1:7777',
        '[::1]:7777',
        '127.0.0.1:1023',
        '127.0.0.1:65536',
        '127.0.0.1:abc',
        '127.0.0.1:0',
        '256.1.1.1:7777',
      ];
      for (final raw in badEndpoints) {
        expect(
          Ipv4MatchService.parseIpv4Endpoint(raw),
          isNull,
          reason: raw,
        );
      }
    });

    testWidgets(
        'F3.B2 Host dialog rejects ports 1023, 65536, and non-numeric input',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('开画室（IPv4:7777）'));
      await tester.pumpAndSettle();

      for (final invalidPort in const ['1023', '65536', 'not_a_port']) {
        await tester.enterText(
          find.widgetWithText(TextField, '监听端口（1024–65535）'),
          invalidPort,
        );
        await tester.tap(find.text('创建画室'));
        await tester.pump();
        expect(find.text('端口需在 1024..65535 之间'), findsOneWidget);
        expect(fixture.matchService.isHosting, isFalse);
      }

      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
    });

    testWidgets(
        'F3.B3 Join dialog rejects IPv6 and shows connection error on closed port',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final closedPort = await tester.runAsync(allocateFreeLoopbackPort);
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('加入好友'));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.widgetWithText(TextField, '房主 IPv4:端口'),
        '::1:7777',
      );
      await tester.tap(find.text('连接画室'));
      await tester.pump();
      expect(find.text('请输入有效 IPv4 与端口（1024–65535）'), findsOneWidget);

      await tester.enterText(
        find.widgetWithText(TextField, '房主 IPv4:端口'),
        '127.0.0.1:$closedPort',
      );
      await tester.tap(find.text('连接画室'));
      await pumpRealAsync(tester, rounds: 5);

      expect(find.text('无法连接到 127.0.0.1:$closedPort'), findsOneWidget);
      expect(fixture.matchService.isConnected, isFalse);

      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
    });

    test('F3.B4 Malformed TCP line is ignored without breaking valid packets',
        () async {
      final host = Ipv4MatchService();
      addTearDown(host.dispose);
      final inbox = <Map<String, dynamic>>[];
      final sub = host.messages.listen(inbox.add);
      addTearDown(sub.cancel);

      final port = await allocateFreeLoopbackPort();
      await host.host(port);

      final rawSocket = await Socket.connect('127.0.0.1', port);
      addTearDown(rawSocket.close);

      rawSocket.write('not_json_payload\n');
      rawSocket.write('{"type":"hello","name":"合法玩家"}\n');
      await rawSocket.flush();

      await waitUntil(() => inbox.any((m) => m['type'] == 'hello'));
      expect(inbox.length, 1);
      expect(inbox.first['name'], '合法玩家');
    });

    testWidgets(
        'F3.B5 Client disconnect updates host lobby roster and emits clientDisconnected',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final peer = LoopbackJsonPeer();
      addTearDown(peer.dispose);

      final disconnectedIds = <int>[];
      final sub = fixture.matchService.clientDisconnected.listen(
        disconnectedIds.add,
      );
      addTearDown(sub.cancel);

      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await fixture.matchService.host(p);
        return p;
      });

      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      final managed = await pumpStudioPage(tester, vm);

      await tester.runAsync(() async {
        await peer.connect(port);
        peer.send({'type': 'hello', 'name': '临时玩家'});
        await waitUntil(() => vm.matchState.players.length == 2);
      });
      await tester.pump();
      expect(vm.matchState.players.length, 2);

      await tester.runAsync(() async {
        await peer.service.disconnect();
        await waitUntil(() => vm.matchState.players.length == 1);
      });
      await tester.pump();

      expect(vm.matchState.players.length, 1);
      expect(disconnectedIds, isNotEmpty);
      managed.disposeOnce();
    });
  });

  // =========================================================================
  // F4 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F4 Boundary: Match Capacity, Scoring & Spoiler Guards', () {
    testWidgets('F4.B1 Host cannot start match alone with fewer than 2 players',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final port = await runAsyncValue(tester, allocateFreeLoopbackPort);
      await tester.runAsync(() => fixture.matchService.host(port));

      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      final managed = await pumpStudioPage(tester, vm);

      expect(vm.canStartMatch, isFalse);
      expect(vm.startMultiplayerMatch(), isFalse);
      expect(vm.matchState.phase, MatchPhase.lobby);
      expect(find.text('至少需要 2 名玩家才能开始对局，请等待好友加入…'), findsOneWidget);
      managed.disposeOnce();
    });

    testWidgets('F4.B2 Room at maxPlayers=2 rejects 3rd joining player',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final peer1 = LoopbackJsonPeer();
      final peer2 = LoopbackJsonPeer();
      addTearDown(() async {
        await peer2.dispose();
        await peer1.dispose();
      });

      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await fixture.matchService.host(p);
        return p;
      });

      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(reduceMotion: true),
        matchConfig: const MatchConfig(maxPlayers: 2),
      );
      final managed = await pumpStudioPage(tester, vm);

      await tester.runAsync(() async {
        await peer1.connect(port);
        peer1.send({'type': 'hello', 'name': '玩家2'});
        await waitUntil(() => vm.matchState.players.length == 2);

        await peer2.connect(port);
        peer2.send({'type': 'hello', 'name': '超员玩家3'});
        await Future<void>.delayed(const Duration(milliseconds: 120));
      });
      await tester.pump();

      expect(vm.matchState.players.length, 2);
      expect(vm.matchState.players.any((p) => p.name == '超员玩家3'), isFalse);
      managed.disposeOnce();
    });

    test(
        'F4.B3 isGuessCorrect rejects empty/partial guesses and scoring handles edge times',
        () {
      const state = MatchState(
        phase: MatchPhase.drawing,
        currentWord: '长颈鹿',
        acceptedAliases: ['颈鹿'],
      );
      expect(state.isGuessCorrect(''), isFalse);
      expect(state.isGuessCorrect('   '), isFalse);
      expect(state.isGuessCorrect('长颈'), isFalse);

      expect(MatchState.calculateGuessPoints(30, 0), greaterThan(0));
      expect(MatchState.calculateGuessPoints(-5, 60), greaterThan(0));
      expect(
        MatchState.calculateGuessPoints(999, 60),
        equals(MatchState.calculateGuessPoints(60, 60)),
      );
    });

    testWidgets(
        'F4.B4 Non-drawer client never receives plain secret word during active turn',
        (tester) async {
      setDesktopViewport(tester);
      final hostFixture = createSyncE2eFixture();
      final guestFixture = createSyncE2eFixture();
      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await hostFixture.matchService.host(p);
        return p;
      });

      final hostVm = StudioViewModel(
        wordBank: hostFixture.wordBank,
        settingsRepo: hostFixture.settingsRepo,
        historyRepo: hostFixture.historyRepo,
        matchService: hostFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(
          displayName: '房主',
          reduceMotion: true,
        ),
      );
      final hostManaged = ManagedStudioVm(hostVm);

      await tester.runAsync(() async {
        await guestFixture.matchService.join(
          Ipv4Endpoint(host: '127.0.0.1', port: port),
        );
      });

      final guestVm = StudioViewModel(
        wordBank: guestFixture.wordBank,
        settingsRepo: guestFixture.settingsRepo,
        historyRepo: guestFixture.historyRepo,
        matchService: guestFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(
          displayName: '猜词者',
          reduceMotion: true,
        ),
      );
      final guestManaged = await pumpStudioPage(tester, guestVm);

      await tester.runAsync(() async {
        await waitUntil(() => hostVm.matchState.players.length == 2);
      });
      expect(hostVm.startMultiplayerMatch(), isTrue);
      await pumpRealAsync(tester, rounds: 4);

      try {
        expect(hostVm.matchState.currentWord, isNotEmpty);
        expect(guestVm.matchState.currentWord, isEmpty);
      } finally {
        guestManaged.disposeOnce();
        hostManaged.disposeOnce();
      }
    });

    testWidgets(
        'F4.B5 Non-drawer client cannot draw locally during another player turn',
        (tester) async {
      setDesktopViewport(tester);
      final hostFixture = createSyncE2eFixture();
      final guestFixture = createSyncE2eFixture();
      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await hostFixture.matchService.host(p);
        return p;
      });

      final hostVm = StudioViewModel(
        wordBank: hostFixture.wordBank,
        settingsRepo: hostFixture.settingsRepo,
        historyRepo: hostFixture.historyRepo,
        matchService: hostFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(
          displayName: '房主画手',
          reduceMotion: true,
        ),
      );
      final hostManaged = ManagedStudioVm(hostVm);

      await tester.runAsync(() async {
        await guestFixture.matchService.join(
          Ipv4Endpoint(host: '127.0.0.1', port: port),
        );
      });
      final guestVm = StudioViewModel(
        wordBank: guestFixture.wordBank,
        settingsRepo: guestFixture.settingsRepo,
        historyRepo: guestFixture.historyRepo,
        matchService: guestFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(
          displayName: '猜词者',
          reduceMotion: true,
        ),
      );
      final guestManaged = await pumpStudioPage(tester, guestVm);

      await tester.runAsync(() async {
        await waitUntil(() => hostVm.matchState.players.length == 2);
      });
      expect(hostVm.startMultiplayerMatch(), isTrue);
      await pumpRealAsync(tester, rounds: 4);

      try {
        await drawNormalizedStrokeOnCanvas(tester, const [
          Offset(0.2, 0.2),
          Offset(0.7, 0.7),
        ]);
        expect(guestVm.marks, isEmpty);
      } finally {
        guestManaged.disposeOnce();
        hostManaged.disposeOnce();
      }
    });
  });

  // =========================================================================
  // F5 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F5 Boundary: Dynamic Island Chat Constraints', () {
    testWidgets('F5.B1 Empty and whitespace-only messages are ignored',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      await pumpStudioPage(tester, vm);

      await sendMessageInDynamicIsland(tester, '    \t  ');
      expect(vm.chatMessages, isEmpty);
      expect(find.text('还没有消息，发一句话打个招呼吧～'), findsOneWidget);
    });

    testWidgets('F5.B2 Long 200+ char chat text renders without overflow',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      await pumpStudioPage(tester, vm);

      final longMsg = List.filled(45, '喵朵朵').join();
      vm.pushSystemChat(longMsg, longMsg);
      await tester.pump();
      expect(tester.takeException(), isNull);

      await openDynamicIslandChat(tester);
      expect(tester.takeException(), isNull);

      await tester.pump(const Duration(seconds: 4));
    });

    testWidgets(
        'F5.B3 Expanded DynamicIslandChat clamps to narrow viewport without overflow',
        (tester) async {
      tester.view.physicalSize = const Size(320, 300);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      addTearDown(vm.dispose);
      vm.toggleChat(true);

      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.buildTheme(),
          home: Scaffold(
            body: Stack(
              children: [
                DynamicIslandChat(viewModel: vm, reduceMotion: true),
              ],
            ),
          ),
        ),
      );
      await tester.pump();

      expect(tester.takeException(), isNull);
      final box = tester.getSize(find.byType(AnimatedContainer));
      expect(box.width, lessThanOrEqualTo(320));
      expect(box.height, lessThanOrEqualTo(300));
    });

    testWidgets(
        'F5.B4 Remote chat toast while collapsed auto-dismisses after 3.5 seconds',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final peer = LoopbackJsonPeer();
      addTearDown(peer.dispose);

      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await fixture.matchService.host(p);
        return p;
      });

      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      final managed = await pumpStudioPage(tester, vm);

      // Clear initial lobby toast first.
      await tester.pump(const Duration(seconds: 4));
      expect(vm.islandToast, isNull);

      await tester.runAsync(() async {
        await peer.connect(port);
        peer.send({'type': 'chat', 'sender': '客官', 'text': '你好'});
        await waitUntil(() => vm.chatMessages.any((m) => m.text == '你好'));
      });
      await tester.pump();
      try {
        expect(vm.islandToast, isNotNull);

        await tester.pump(const Duration(seconds: 4));
        expect(vm.islandToast, isNull);
      } finally {
        managed.disposeOnce();
      }
    });

    testWidgets(
        'F5.B5 Collapsed DynamicIslandChat shows unread count badge and clears on open',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final peer = LoopbackJsonPeer();
      addTearDown(peer.dispose);

      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await fixture.matchService.host(p);
        return p;
      });

      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      final managed = await pumpStudioPage(tester, vm);

      await tester.runAsync(() async {
        await peer.connect(port);
        peer.send({'type': 'hello', 'name': '小红'});
        await peer.waitForType('roster');
      });
      await tester.pump();
      expect(vm.startMultiplayerMatch(), isTrue);
      await tester.pump();
      await tester.pump(const Duration(seconds: 4));

      await tester.runAsync(() async {
        peer.send({'type': 'chat', 'sender': '小红', 'text': '消息1'});
        peer.send({'type': 'chat', 'sender': '小红', 'text': '消息2'});
        await waitUntil(
          () => vm.chatMessages.where((m) => !m.isSystem).length == 2,
        );
      });
      await tester.pump();
      await tester.pump(const Duration(seconds: 4));

      try {
        expect(
          find.descendant(
            of: find.byType(DynamicIslandChat),
            matching: find.textContaining('2'),
          ),
          findsOneWidget,
        );

        await openDynamicIslandChat(tester);
        await tester.tap(find.text('收起'));
        await tester.pump();

        expect(
          find.descendant(
            of: find.byType(DynamicIslandChat),
            matching: find.textContaining('2'),
          ),
          findsNothing,
        );
      } finally {
        managed.disposeOnce();
      }
    });
  });
}
