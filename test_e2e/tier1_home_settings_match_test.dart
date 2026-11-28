import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';
import 'package:moewdoodle/domain/models/match_state.dart';
import 'package:moewdoodle/domain/models/review_session.dart';
import 'package:moewdoodle/domain/models/stroke.dart';
import 'package:moewdoodle/ui/core/app_theme.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';
import 'package:moewdoodle/ui/features/studio/views/dynamic_island_chat.dart';
import 'package:moewdoodle/ui/features/studio/views/sketch_canvas.dart';

import 'helpers/e2e_harness.dart';

void main() {
  // =========================================================================
  // F1: Home, Artwork Carousel & Mode Navigation (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F1: Home, Artwork Carousel & Mode Navigation', () {
    testWidgets('F1.T1 renders title, mode buttons, and valid artwork credit',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      expect(find.text('喵朵朵 · MoewDoodle'), findsOneWidget);
      expect(find.text('多人你画我猜 · 矢量画板派对'), findsOneWidget);
      expect(find.text('开画室（IPv4:7777）'), findsOneWidget);
      expect(find.text('加入好友'), findsOneWidget);
      expect(find.text('单人抽题练习'), findsOneWidget);
      expect(find.text('自由试画'), findsOneWidget);
      expect(find.text('复盘历史'), findsOneWidget);
      expect(find.text('设置'), findsOneWidget);

      final validCredits = AppTheme.artworks.map((a) => a.credit).toSet();
      final chip = tester.widget<ActionChip>(find.byType(ActionChip));
      final chipLabel = (chip.label as Text).data;
      expect(validCredits.contains(chipLabel), isTrue);
    });

    testWidgets('F1.T2 tapping artwork credit advances carousel artwork',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      final chipFinder = find.byType(ActionChip);
      final initialCredit =
          ((tester.widget<ActionChip>(chipFinder).label) as Text).data;

      await tester.tap(chipFinder);
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));

      final nextCredit =
          ((tester.widget<ActionChip>(chipFinder).label) as Text).data;
      expect(nextCredit, isNotNull);
      expect(nextCredit, isNot(equals(initialCredit)));
      expect(AppTheme.artworks.any((a) => a.credit == nextCredit), isTrue);
    });

    testWidgets('F1.T3 FreeDraw entry navigates to StudioPage and back',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();

      expect(find.text('自由试画'), findsOneWidget);
      expect(find.byType(SketchCanvas), findsOneWidget);
      expect(find.text('返回主菜单'), findsOneWidget);

      await tester.tap(find.text('返回主菜单'));
      await tester.pumpAndSettle();

      expect(find.text('喵朵朵 · MoewDoodle'), findsOneWidget);
    });

    testWidgets('F1.T4 SoloPractice StudioPage displays prompt and next control',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.soloPractice,
        settings: const BrushSettingsData(reduceMotion: true),
        practiceCount: 3,
        practiceSeconds: 60,
      );
      final managed = await pumpStudioPage(tester, vm);

      expect(find.textContaining('第 1 题：'), findsOneWidget);
      expect(find.text('下一题'), findsOneWidget);
      expect(find.text('查看复盘'), findsOneWidget);
      expect(vm.matchState.currentWord, isNotEmpty);
      managed.disposeOnce();
    });

    testWidgets('F1.T5 Review History dialog shows empty state and saved items',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('复盘历史'));
      await pumpRealAsync(tester);
      expect(find.text('复盘历史'), findsWidgets);
      expect(
        find.text('暂无本机复盘记录，完成练习或对局后会自动保存。'),
        findsOneWidget,
      );
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();

      await tester.runAsync(() async {
        await fixture.historyRepo.saveSession(
          const ReviewSession(
            id: 'f1_t5_session',
            createdAtMs: 1700000001000,
            mode: 'practice',
            title: '测试练习复盘',
            fixedQuestions: true,
            records: [
              ReviewRecord(
                turn: 1,
                round: 1,
                word: '西瓜',
                painter: '测试画师',
                marks: [
                  StrokeMark(
                    style: BrushStyle.round,
                    colorValue: 0xFFE9EFFC,
                    width: 8,
                    points: [Offset(0.2, 0.2), Offset(0.6, 0.6)],
                  ),
                ],
              ),
            ],
          ),
        );
      });

      await tester.tap(find.text('复盘历史'));
      await pumpRealAsync(tester);
      expect(find.text('测试练习复盘'), findsOneWidget);
      expect(find.text('共 1 题'), findsOneWidget);

      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
    });
  });

  // =========================================================================
  // F2: Settings & Preference Persistence (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F2: Settings & Preference Persistence', () {
    testWidgets('F2.T1 Settings dialog saves nickname, port, and reduceMotion',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('设置'));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.widgetWithText(TextField, '昵称'),
        '喵星画手',
      );
      await tester.enterText(
        find.widgetWithText(TextField, '自定义联机端口 (1024–65535)'),
        '8899',
      );
      await tester.tap(find.text('减少动画'));
      await tester.pump();

      await tester.tap(find.text('保存'));
      await pumpRealAsync(tester);

      expect(find.text('开画室（IPv4:8899）'), findsOneWidget);

      final loaded = await tester.runAsync(() => fixture.settingsRepo.load());
      expect(loaded!.displayName, '喵星画手');
      expect(loaded.customPort, 8899);
      expect(loaded.reduceMotion, isTrue);
    });

    test('F2.T2 BrushSettingsRepository round-trips all persisted preferences',
        () async {
      final fixture = await createManagedE2eFixture();
      const input = BrushSettingsData(
        displayName: '圆笔大师',
        customPort: 9123,
        lastHostAddress: '192.168.1.42:9123',
        brushStyleId: 6,
        brushWidth: 16.5,
        reduceMotion: true,
        soundEnabled: false,
      );
      await fixture.settingsRepo.save(input);

      final reloadedRepo =
          BrushSettingsRepository(filePath: fixture.settingsFilePath);
      final output = await reloadedRepo.load();

      expect(output.displayName, '圆笔大师');
      expect(output.customPort, 9123);
      expect(output.lastHostAddress, '192.168.1.42:9123');
      expect(output.brushStyleId, 6);
      expect(output.brushWidth, 16.5);
      expect(output.reduceMotion, isTrue);
      expect(output.soundEnabled, isFalse);
    });

    testWidgets(
        'F2.T3 Studio brush and width changes persist to BrushSettingsRepository',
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

      await tapToolByTooltip(tester, '发光笔');
      await tester.tap(find.text('XL'));
      await pumpRealAsync(tester);

      final saved = await tester.runAsync(() => fixture.settingsRepo.load());
      expect(saved!.brushStyleId, BrushStyle.glow.id);
      expect(saved.brushWidth, 22.0);
    });

    testWidgets('F2.T4 reduceMotion setting propagates to DynamicIslandChat',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await tester.runAsync(() async {
        await fixture.settingsRepo.save(
          const BrushSettingsData(reduceMotion: true),
        );
      });
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();

      final island = tester.widget<DynamicIslandChat>(
        find.byType(DynamicIslandChat),
      );
      expect(island.reduceMotion, isTrue);
    });

    testWidgets('F2.T5 cancelling Settings dialog discards edits',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('设置'));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.widgetWithText(TextField, '昵称'),
        '未保存昵称',
      );
      await tester.enterText(
        find.widgetWithText(TextField, '自定义联机端口 (1024–65535)'),
        '9988',
      );
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();

      expect(find.text('开画室（IPv4:7777）'), findsOneWidget);
      final loaded = await tester.runAsync(() => fixture.settingsRepo.load());
      expect(loaded!.displayName, '小画家');
      expect(loaded.customPort, 7777);
    });
  });

  // =========================================================================
  // F3: IPv4 Host & Join Direct Connect (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F3: IPv4 Host & Join Direct Connect', () {
    test('F3.T1 parseIpv4Endpoint and isValidIpv4 accept valid IPv4 endpoints',
        () {
      expect(Ipv4MatchService.isValidIpv4('127.0.0.1'), isTrue);
      expect(Ipv4MatchService.isValidIpv4('192.168.10.25'), isTrue);

      final withPort = Ipv4MatchService.parseIpv4Endpoint('127.0.0.1:8123');
      expect(withPort, isNotNull);
      expect(withPort!.host, '127.0.0.1');
      expect(withPort.port, 8123);
      expect(withPort.toString(), '127.0.0.1:8123');

      final defaultPort = Ipv4MatchService.parseIpv4Endpoint(
        '10.0.0.5',
        defaultPort: 7890,
      );
      expect(defaultPort, isNotNull);
      expect(defaultPort!.host, '10.0.0.5');
      expect(defaultPort.port, 7890);
    });

    testWidgets(
        'F3.T2 Host dialog binds loopback port and opens waiting lobby',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final port = await tester.runAsync(allocateFreeLoopbackPort);
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('开画室（IPv4:7777）'));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.widgetWithText(TextField, '房主昵称'),
        '测试房主',
      );
      await tester.enterText(
        find.widgetWithText(TextField, '监听端口（1024–65535）'),
        '$port',
      );
      await tester.tap(find.text('创建画室'));
      await pumpRealAsync(tester, rounds: 4);

      expect(find.text('联机等待大厅'), findsOneWidget);
      expect(find.text('在线 1/8 人'), findsOneWidget);
      expect(find.text('测试房主'), findsOneWidget);
      expect(fixture.matchService.isHosting, isTrue);

      // Expire the one-shot 3.5s lobby island toast timer cleanly.
      await tester.pump(const Duration(seconds: 4));
    });

    testWidgets(
        'F3.T3 Join dialog connects to hosted IPv4:port and persists last address',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final hostFixture = createSyncE2eFixture();
      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await hostFixture.matchService.host(p);
        return p;
      });
      final received = <Map<String, dynamic>>[];
      final sub = hostFixture.matchService.messages.listen(received.add);
      addTearDown(sub.cancel);

      await pumpMoewDoodleApp(tester, fixture);
      await tester.tap(find.text('加入好友'));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.widgetWithText(TextField, '我的昵称'),
        '访客喵',
      );
      await tester.enterText(
        find.widgetWithText(TextField, '房主 IPv4:端口'),
        '127.0.0.1:$port',
      );
      await tester.tap(find.text('连接画室'));
      await pumpRealAsync(tester, rounds: 5);

      expect(find.text('联机等待大厅'), findsOneWidget);
      expect(find.text('等待房主开始对局…'), findsOneWidget);
      expect(fixture.matchService.isConnected, isTrue);

      final saved = await tester.runAsync(() => fixture.settingsRepo.load());
      expect(saved!.lastHostAddress, '127.0.0.1:$port');

      await tester.runAsync(() async {
        await waitUntil(() => received.any((m) => m['type'] == 'hello'));
      });
      expect(received.any((m) => m['type'] == 'hello'), isTrue);

      // Expire the one-shot 3.5s join island toast timer cleanly.
      await tester.pump(const Duration(seconds: 4));
    });

    test('F3.T4 Loopback Ipv4MatchService delivers bidirectional JSON messages',
        () async {
      final host = Ipv4MatchService();
      final peer = LoopbackJsonPeer();
      addTearDown(() async {
        await peer.dispose();
        await host.dispose();
      });

      final hostInbox = <Map<String, dynamic>>[];
      final hostSub = host.messages.listen(hostInbox.add);
      addTearDown(hostSub.cancel);

      final port = await allocateFreeLoopbackPort();
      await host.host(port);
      await peer.connect(port);

      peer.send({'type': 'hello', 'name': '小橘'});
      await waitUntil(() => hostInbox.any((m) => m['type'] == 'hello'));
      final hello = hostInbox.firstWhere((m) => m['type'] == 'hello');
      expect(hello['name'], '小橘');
      expect(hello['senderId'], greaterThanOrEqualTo(2));

      host.send({'type': 'ping', 'seq': 1});
      final ping = await peer.waitForType('ping');
      expect(ping['seq'], 1);
    });

    testWidgets(
        'F3.T5 Host lobby increments player count and enables start on 2nd peer',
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
        settings: const BrushSettingsData(
          displayName: '房主喵',
          reduceMotion: true,
        ),
        matchConfig: const MatchConfig(maxPlayers: 4),
      );
      final managed = await pumpStudioPage(tester, vm);

      expect(vm.canStartMatch, isFalse);
      expect(find.text('在线 1/4 人'), findsOneWidget);

      await tester.runAsync(() async {
        await peer.connect(port);
        peer.send({'type': 'hello', 'name': '好友二号'});
        await peer.waitForType('roster');
      });
      await tester.pump();

      expect(find.text('在线 2/4 人'), findsOneWidget);
      expect(find.text('好友二号'), findsOneWidget);
      expect(vm.canStartMatch, isTrue);

      final startBtn = tester.widget<FilledButton>(
        find.widgetWithText(FilledButton, '开始对局'),
      );
      expect(startBtn.onPressed, isNotNull);
      managed.disposeOnce();
    });
  });

  // =========================================================================
  // F4: Multiplayer Match Lifecycle & Guess Scoring (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F4: Multiplayer Match Lifecycle & Guess Scoring', () {
    test('F4.T1 MatchPhase enum and MatchState/PlayerInfo models round-trip',
        () {
      expect(
        MatchPhase.values,
        equals([
          MatchPhase.lobby,
          MatchPhase.choosing,
          MatchPhase.drawing,
          MatchPhase.reveal,
          MatchPhase.results,
        ]),
      );

      const p1 = PlayerInfo(id: 1, name: '房主', isHost: true, score: 120);
      final p1Copy = PlayerInfo.fromJson(p1.toJson());
      expect(p1Copy.id, 1);
      expect(p1Copy.name, '房主');
      expect(p1Copy.isHost, isTrue);
      expect(p1Copy.score, 120);

      const state = MatchState(
        phase: MatchPhase.drawing,
        roundNumber: 1,
        turnNumber: 2,
        drawerId: 1,
        secondsLeft: 45,
        currentWord: '长颈鹿',
        acceptedAliases: ['颈鹿'],
        hintCategory: '动物',
        players: [p1],
      );
      final updated = state.copyWith(phase: MatchPhase.reveal, secondsLeft: 0);
      expect(updated.phase, MatchPhase.reveal);
      expect(updated.currentWord, '长颈鹿');
      expect(updated.players.length, 1);
    });

    test('F4.T2 isGuessCorrect matches word and aliases ignoring space/case',
        () {
      const state = MatchState(
        phase: MatchPhase.drawing,
        currentWord: 'Apple Pie',
        acceptedAliases: ['苹果派', '派'],
      );
      expect(state.isGuessCorrect('apple pie'), isTrue);
      expect(state.isGuessCorrect('  APPLE   pie '), isTrue);
      expect(state.isGuessCorrect('苹果派'), isTrue);
      expect(state.isGuessCorrect(' 苹 果 派 '), isTrue);
      expect(state.isGuessCorrect('香蕉派'), isFalse);
    });

    test('F4.T3 calculateGuessPoints decays monotonically with remaining time',
        () {
      final full = MatchState.calculateGuessPoints(60, 60);
      final mid = MatchState.calculateGuessPoints(30, 60);
      final low = MatchState.calculateGuessPoints(1, 60);
      final zero = MatchState.calculateGuessPoints(0, 60);

      expect(full, greaterThan(mid));
      expect(mid, greaterThan(low));
      expect(low, greaterThanOrEqualTo(zero));
      expect(zero, greaterThan(0));
    });

    testWidgets(
        'F4.T4 Host starting match transitions out of lobby and notifies peer',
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
        settings: const BrushSettingsData(
          displayName: '房主喵',
          reduceMotion: true,
        ),
        matchConfig: const MatchConfig(drawSeconds: 45, maxPlayers: 4),
      );
      final managed = await pumpStudioPage(tester, vm);

      await tester.runAsync(() async {
        await peer.connect(port);
        peer.send({'type': 'hello', 'name': '猜词玩家'});
        await peer.waitForType('roster');
      });
      await tester.pump();

      await tester.tap(find.text('开始对局'));
      await pumpRealAsync(tester);

      expect(vm.matchState.phase, isNot(MatchPhase.lobby));
      expect(find.text('联机等待大厅'), findsNothing);
      await tester.runAsync(() async {
        await waitUntil(
          () => peer.received.any(
            (m) =>
                m['type'] == 'start_match' ||
                m['type'] == 'state_sync' ||
                m['type'] == 'private_word',
          ),
        );
      });
      expect(peer.received, isNotEmpty);
      managed.disposeOnce();
      await tester.runAsync(() async {
        await peer.dispose();
        await fixture.dispose();
      });
    });

    testWidgets('F4.T5 Active drawer strokes sync over loopback to guest VM',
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
      final hostManaged = await pumpStudioPage(tester, hostVm);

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
          displayName: '访客',
          reduceMotion: true,
        ),
      );
      final guestManaged = ManagedStudioVm(guestVm);

      await tester.runAsync(() async {
        await waitUntil(() => hostVm.matchState.players.length == 2);
      });
      await tester.pump();

      expect(hostVm.startMultiplayerMatch(), isTrue);
      await pumpRealAsync(tester);

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.2, 0.2),
        Offset(0.5, 0.5),
        Offset(0.8, 0.3),
      ]);
      await tester.runAsync(() async {
        await waitUntil(() => guestVm.marks.isNotEmpty);
      });

      expect(hostVm.marks.length, 1);
      expect(guestVm.marks.length, 1);
      expect(guestVm.marks.first.points.length, greaterThanOrEqualTo(2));
      guestManaged.disposeOnce();
      hostManaged.disposeOnce();
    });
  });

  // =========================================================================
  // F5: Dynamic Island & Floating Chat (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F5: Dynamic Island & Floating Chat', () {
    testWidgets('F5.T1 DynamicIslandChat starts collapsed and expands on tap',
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

      expect(find.text('💬 聊天'), findsOneWidget);
      expect(find.text('💬 聊天与动态'), findsNothing);

      await openDynamicIslandChat(tester);
      expect(find.text('还没有消息，发一句话打个招呼吧～'), findsOneWidget);
      expect(find.text('发送'), findsOneWidget);
      expect(find.text('收起'), findsOneWidget);
    });

    testWidgets('F5.T2 Sending message via button appends and clears input',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(
          displayName: '朵朵',
          reduceMotion: true,
        ),
      );
      await pumpStudioPage(tester, vm);

      await sendMessageInDynamicIsland(tester, '大家好呀');
      expect(find.text('朵朵：大家好呀'), findsOneWidget);
      expect(vm.chatMessages.length, 1);

      final field = tester.widget<TextField>(
        find.descendant(
          of: find.byType(DynamicIslandChat),
          matching: find.byType(TextField),
        ),
      );
      expect(field.controller!.text, isEmpty);
    });

    testWidgets('F5.T3 Submitting message via keyboard action sends chat',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(
          displayName: '回车测试',
          reduceMotion: true,
        ),
      );
      await pumpStudioPage(tester, vm);

      await openDynamicIslandChat(tester);
      final fieldFinder = find.descendant(
        of: find.byType(DynamicIslandChat),
        matching: find.byType(TextField),
      );
      await tester.enterText(fieldFinder, '键盘提交');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump();

      expect(find.text('回车测试：键盘提交'), findsOneWidget);
    });

    testWidgets('F5.T4 pushSystemChat displays toast on collapsed pill',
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

      vm.pushSystemChat('✨ 系统完整提示', '✨ 岛上短提示');
      await tester.pump();

      expect(find.text('✨ 岛上短提示'), findsOneWidget);
      expect(vm.chatMessages.last.isSystem, isTrue);

      await tester.pump(const Duration(seconds: 4));
      expect(vm.islandToast, isNull);
    });

    testWidgets(
        'F5.T5 Remote chat arrives over loopback and collapse button closes panel',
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
        settings: const BrushSettingsData(
          displayName: '房主',
          reduceMotion: true,
        ),
      );
      final managed = await pumpStudioPage(tester, vm);

      await tester.runAsync(() async {
        await peer.connect(port);
        peer.send({'type': 'hello', 'name': '远处玩家'});
        await peer.waitForType('roster');
      });
      await tester.pump();
      expect(vm.startMultiplayerMatch(), isTrue);
      await tester.pump();

      await openDynamicIslandChat(tester);
      await tester.runAsync(() async {
        peer.send({'type': 'chat', 'sender': '远处玩家', 'text': '你画得真棒'});
        await waitUntil(
          () => vm.chatMessages.any((m) => m.text == '你画得真棒'),
        );
      });
      await tester.pump();

      expect(find.text('远处玩家：你画得真棒'), findsOneWidget);

      await tester.tap(find.text('收起'));
      await tester.pump();
      expect(find.text('💬 聊天与动态'), findsNothing);
      expect(vm.chatOpen, isFalse);
      managed.disposeOnce();
      await tester.runAsync(() async {
        await peer.dispose();
        await fixture.dispose();
      });
    });
  });
}
