import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/repositories/review_history_repository.dart';
import 'package:moewdoodle/data/repositories/word_bank_repository.dart';
import 'package:moewdoodle/domain/models/review_session.dart';
import 'package:moewdoodle/domain/models/stroke.dart';

Directory _createTempDir(String prefix) {
  final dir = Directory.systemTemp.createTempSync(prefix);
  addTearDown(() async {
    if (await dir.exists()) {
      await dir.delete(recursive: true);
    }
  });
  return dir;
}

ReviewSession _sampleSession({
  required String id,
  required int createdAtMs,
  String word = '小猫',
  List<double> pressures = const [0.3, 0.8],
}) {
  return ReviewSession(
    id: id,
    createdAtMs: createdAtMs,
    mode: 'practice',
    title: '复盘-$id',
    fixedQuestions: true,
    records: [
      ReviewRecord(
        turn: 1,
        round: 1,
        word: word,
        painter: '画手',
        marks: [
          StrokeMark(
            style: BrushStyle.pencil,
            colorValue: 0xFF67DFBD,
            width: 6.0,
            points: const [Offset(0.1, 0.2), Offset(0.6, 0.7)],
            pressures: pressures,
          ),
        ],
      ),
    ],
  );
}

void main() {
  group('resolveMoewDoodleAppDataDirectory', () {
    test('resolves macOS Application Support under HOME', () {
      final homeDir = _createTempDir('moew_macos_home_');
      final tempFallback = _createTempDir('moew_macos_tmp_');

      final resolved = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'macos',
        environment: {'HOME': homeDir.path},
        systemTempDirectory: tempFallback,
      );

      expect(
        resolved.path,
        '${homeDir.path}${Platform.pathSeparator}Library${Platform.pathSeparator}Application Support${Platform.pathSeparator}moewdoodle',
      );
      expect(resolved.existsSync(), isTrue);
    });

    test('resolves Linux XDG_DATA_HOME precedence and .local/share fallback', () {
      final homeDir = _createTempDir('moew_linux_home_');
      final xdgDir = _createTempDir('moew_linux_xdg_');
      final tempFallback = _createTempDir('moew_linux_tmp_');

      final withXdg = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'linux',
        environment: {'HOME': homeDir.path, 'XDG_DATA_HOME': xdgDir.path},
        systemTempDirectory: tempFallback,
      );
      expect(withXdg.path, '${xdgDir.path}${Platform.pathSeparator}moewdoodle');

      final withoutXdg = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'linux',
        environment: {'HOME': homeDir.path},
        systemTempDirectory: tempFallback,
      );
      expect(
        withoutXdg.path,
        '${homeDir.path}${Platform.pathSeparator}.local${Platform.pathSeparator}share${Platform.pathSeparator}moewdoodle',
      );
    });

    test('resolves Windows APPDATA, LOCALAPPDATA, and USERPROFILE order', () {
      final tempFallback = _createTempDir('moew_win_tmp_');

      final appDataDir = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'windows',
        environment: {
          'APPDATA': r'C:\Users\me\AppData\Roaming',
          'LOCALAPPDATA': r'C:\Users\me\AppData\Local',
          'USERPROFILE': r'C:\Users\me',
        },
        systemTempDirectory: tempFallback,
        writabilityCheck: (dir) => !dir.path.startsWith(tempFallback.path),
      );
      expect(appDataDir.path, r'C:\Users\me\AppData\Roaming\moewdoodle');

      final localFallback = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'windows',
        environment: {
          'LOCALAPPDATA': r'C:\Users\me\AppData\Local',
          'USERPROFILE': r'C:\Users\me',
        },
        systemTempDirectory: tempFallback,
        writabilityCheck: (dir) => !dir.path.startsWith(tempFallback.path),
      );
      expect(localFallback.path, r'C:\Users\me\AppData\Local\moewdoodle');

      final profileFallback = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'windows',
        environment: {'USERPROFILE': r'C:\Users\me'},
        systemTempDirectory: tempFallback,
        writabilityCheck: (dir) => !dir.path.startsWith(tempFallback.path),
      );
      expect(profileFallback.path, r'C:\Users\me\.moewdoodle');
    });

    test('resolves Android sibling files directory from cache temp dir', () {
      final appRoot = _createTempDir('moew_android_root_');
      final cacheDir = Directory('${appRoot.path}${Platform.pathSeparator}cache')
        ..createSync();
      final seenCandidates = <String>[];

      final resolved = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'android',
        environment: const {},
        systemTempDirectory: cacheDir,
        writabilityCheck: (dir) {
          seenCandidates.add(dir.path);
          return dir.path.startsWith(appRoot.path);
        },
      );

      expect(
        resolved.path,
        '${appRoot.path}${Platform.pathSeparator}files${Platform.pathSeparator}moewdoodle',
      );
      expect(
        seenCandidates.first,
        '${appRoot.path}${Platform.pathSeparator}files${Platform.pathSeparator}moewdoodle',
      );
    });

    test('falls back safely to systemTemp when candidates are unwritable or env is empty',
        () {
      final root = _createTempDir('moew_unwritable_');
      final tempFallback = _createTempDir('moew_fallback_tmp_');
      final blockingFile = File('${root.path}${Platform.pathSeparator}blocked')
        ..writeAsStringSync('not a directory');

      final fromFileBlock = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'linux',
        environment: {'XDG_DATA_HOME': blockingFile.path},
        systemTempDirectory: tempFallback,
      );
      expect(
        fromFileBlock.path,
        '${tempFallback.path}${Platform.pathSeparator}moewdoodle',
      );

      final fromDeniedCheck = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'macos',
        environment: {'HOME': root.path},
        systemTempDirectory: tempFallback,
        writabilityCheck: (_) => false,
      );
      expect(
        fromDeniedCheck.path,
        '${tempFallback.path}${Platform.pathSeparator}moewdoodle',
      );

      final fromEmptyEnv = resolveMoewDoodleAppDataDirectory(
        operatingSystem: 'macos',
        environment: const {},
        systemTempDirectory: tempFallback,
      );
      expect(
        fromEmptyEnv.path,
        '${tempFallback.path}${Platform.pathSeparator}moewdoodle',
      );
    });

    test('zero-arg repositories construct synchronously without disk I/O', () {
      expect(() => BrushSettingsRepository(), returnsNormally);
      expect(() => ReviewHistoryRepository(), returnsNormally);
    });
  });

  group('BrushSettingsData & BrushSettingsRepository', () {
    test('defaults, copyWith, and JSON round-trip including stylusOnly', () {
      const defaults = BrushSettingsData();
      expect(defaults.displayName, '小画家');
      expect(defaults.customPort, 7777);
      expect(defaults.lastHostAddress, '127.0.0.1:7777');
      expect(defaults.brushStyleId, 0);
      expect(defaults.brushWidth, 7.0);
      expect(defaults.reduceMotion, isFalse);
      expect(defaults.soundEnabled, isTrue);
      expect(defaults.stylusOnly, isFalse);

      final enabled = defaults.copyWith(
        displayName: '猫猫',
        customPort: 8899,
        brushStyleId: 6,
        brushWidth: 12.5,
        reduceMotion: true,
        soundEnabled: false,
        stylusOnly: true,
      );
      expect(enabled.stylusOnly, isTrue);
      expect(enabled.soundEnabled, isFalse);
      expect(enabled.displayName, '猫猫');

      final toggledBack = enabled.copyWith(stylusOnly: false);
      expect(toggledBack.stylusOnly, isFalse);
      expect(toggledBack.displayName, '猫猫');

      final roundTripped = BrushSettingsData.fromJson(enabled.toJson());
      expect(roundTripped.displayName, '猫猫');
      expect(roundTripped.customPort, 8899);
      expect(roundTripped.brushStyleId, 6);
      expect(roundTripped.brushWidth, 12.5);
      expect(roundTripped.reduceMotion, isTrue);
      expect(roundTripped.soundEnabled, isFalse);
      expect(roundTripped.stylusOnly, isTrue);
    });

    test('fromJson handles legacy payloads, mistyped fields, and sanitization',
        () {
      final legacy = BrushSettingsData.fromJson({
        'display_name': '  阿花  ',
        'custom_port': 80,
        'brush_style_id': 99,
        'brush_width': 100.0,
      });
      expect(legacy.displayName, '阿花');
      expect(legacy.customPort, 1024);
      expect(legacy.brushStyleId, 0);
      expect(legacy.brushWidth, 32.0);
      expect(legacy.soundEnabled, isTrue);
      expect(legacy.stylusOnly, isFalse);

      final mistyped = BrushSettingsData.fromJson({
        'display_name': '   ',
        'custom_port': 'bad_port',
        'last_host_address': 123,
        'brush_style_id': 7,
        'brush_width': 'bad_width',
        'reduce_motion': 'yes',
        'sound_enabled': 0,
        'stylus_only': 'true',
      });
      expect(mistyped.displayName, '小画家');
      expect(mistyped.customPort, 7777);
      expect(mistyped.lastHostAddress, '127.0.0.1:7777');
      expect(mistyped.brushStyleId, 7);
      expect(mistyped.brushWidth, 7.0);
      expect(mistyped.reduceMotion, isFalse);
      expect(mistyped.soundEnabled, isTrue);
      expect(mistyped.stylusOnly, isFalse);
    });

    test('persists via directoryProvider and filePath and handles corrupt JSON',
        () async {
      final dir = _createTempDir('moew_settings_dir_');
      final repoA = BrushSettingsRepository(directoryProvider: () => dir);
      final repoB = BrushSettingsRepository(directoryProvider: () => dir);

      // Missing file returns defaults.
      expect((await repoA.load()).stylusOnly, isFalse);

      const saved = BrushSettingsData(
        displayName: '画手A',
        customPort: 9001,
        brushStyleId: 1,
        brushWidth: 14.0,
        reduceMotion: true,
        soundEnabled: false,
        stylusOnly: true,
      );
      await repoA.save(saved);

      final settingsFile = File(
        '${dir.path}${Platform.pathSeparator}moewdoodle_settings.json',
      );
      expect(await settingsFile.exists(), isTrue);

      final loaded = await repoB.load();
      expect(loaded.displayName, '画手A');
      expect(loaded.customPort, 9001);
      expect(loaded.brushStyleId, 1);
      expect(loaded.brushWidth, 14.0);
      expect(loaded.reduceMotion, isTrue);
      expect(loaded.soundEnabled, isFalse);
      expect(loaded.stylusOnly, isTrue);

      // Corrupt and non-Map JSON fall back to defaults.
      await settingsFile.writeAsString('{bad');
      expect((await repoB.load()).displayName, '小画家');
      await settingsFile.writeAsString('[1, 2, 3]');
      expect((await repoB.load()).displayName, '小画家');

      // Legacy filePath constructor works.
      final explicitPath = '${dir.path}${Platform.pathSeparator}legacy.json';
      final legacyRepo = BrushSettingsRepository(filePath: explicitPath);
      await legacyRepo.save(saved);
      expect((await legacyRepo.load()).stylusOnly, isTrue);
    });

    test('fromJson falls back to defaults on NaN and Infinity numeric values',
        () {
      final fromNan = BrushSettingsData.fromJson({
        'brush_style_id': double.nan,
        'custom_port': double.nan,
        'brush_width': double.nan,
      });
      expect(fromNan.brushStyleId, 0);
      expect(fromNan.customPort, 7777);
      expect(fromNan.brushWidth, 7.0);

      final fromPosInf = BrushSettingsData.fromJson({
        'brush_style_id': double.infinity,
        'custom_port': double.infinity,
        'brush_width': double.infinity,
      });
      expect(fromPosInf.brushStyleId, 0);
      expect(fromPosInf.customPort, 7777);
      expect(fromPosInf.brushWidth, 7.0);

      final fromNegInf = BrushSettingsData.fromJson({
        'brush_style_id': double.negativeInfinity,
        'custom_port': double.negativeInfinity,
        'brush_width': double.negativeInfinity,
      });
      expect(fromNegInf.brushStyleId, 0);
      expect(fromNegInf.customPort, 7777);
      expect(fromNegInf.brushWidth, 7.0);
    });

    test('concurrent save() calls serialize cleanly without corrupting JSON',
        () async {
      final dir = _createTempDir('moew_settings_concurrent_');
      final repo = BrushSettingsRepository(directoryProvider: () => dir);
      final settingsFile = File(
        '${dir.path}${Platform.pathSeparator}moewdoodle_settings.json',
      );

      for (var trial = 0; trial < 5; trial++) {
        final ops = <Future<void>>[];
        for (var i = 0; i < 25; i++) {
          ops.add(
            repo.save(
              BrushSettingsData(
                displayName: 'Player_${trial}_$i',
                customPort: 7000 + i,
                brushStyleId: const [0, 1, 6, 7][i % 4],
                brushWidth: 4.0 + i * 0.5,
                stylusOnly: i.isEven,
              ),
            ),
          );
          ops.add(repo.load().then((_) {}));
        }
        await Future.wait(ops);

        final raw = await settingsFile.readAsString();
        final decoded = jsonDecode(raw);
        expect(decoded, isA<Map<String, dynamic>>());

        final loaded = await repo.load();
        expect(loaded.displayName, startsWith('Player_${trial}_'));
      }

      final leftoverTmps = dir
          .listSync()
          .where((e) => e.path.endsWith('.tmp'))
          .toList();
      expect(leftoverTmps, isEmpty);
    });
  });

  group('ReviewHistoryRepository', () {
    test('isolates directories and shares root cleanly with BrushSettingsRepository',
        () async {
      final sharedRoot = _createTempDir('moew_shared_root_');
      final otherRoot = _createTempDir('moew_other_root_');

      final settingsRepo =
          BrushSettingsRepository(directoryProvider: () => sharedRoot);
      final historyA =
          ReviewHistoryRepository(directoryProvider: () => sharedRoot);
      final historyB =
          ReviewHistoryRepository(directoryProvider: () => otherRoot);

      await settingsRepo.save(const BrushSettingsData(stylusOnly: true));
      await historyA.saveSession(_sampleSession(id: 's1', createdAtMs: 1000));

      final listA = await historyA.listSessions();
      expect(listA.map((s) => s.id).toList(), ['s1']);
      expect(await historyB.listSessions(), isEmpty);
      expect((await settingsRepo.load()).stylusOnly, isTrue);

      // Legacy directoryPath constructor works.
      final legacyDir = _createTempDir('moew_legacy_hist_');
      final legacyHistory =
          ReviewHistoryRepository(directoryPath: legacyDir.path);
      await legacyHistory.saveSession(_sampleSession(id: 'l1', createdAtMs: 500));
      expect((await legacyHistory.listSessions()).first.id, 'l1');
    });

    test(
        'saveSession guards empty records, generates unique auto-IDs, sanitizes IDs, and sorts deterministically',
        () async {
      final root = _createTempDir('moew_hist_save_');
      final repo = ReviewHistoryRepository(directoryProvider: () => root);

      expect(await repo.listSessions(), isEmpty);

      final emptyId = await repo.saveSession(const ReviewSession(
        id: '',
        createdAtMs: 1000,
        mode: 'practice',
        title: '空',
        fixedQuestions: true,
        records: [],
      ));
      expect(emptyId, isEmpty);
      expect(await repo.listSessions(), isEmpty);

      final auto1 = await repo.saveSession(
        _sampleSession(id: '', createdAtMs: 0, word: '小猫'),
      );
      final auto2 = await repo.saveSession(
        _sampleSession(id: '', createdAtMs: 0, word: '小狗'),
      );
      expect(auto1, isNotEmpty);
      expect(auto2, isNotEmpty);
      expect(auto1, isNot(auto2));

      // Path-unsafe ID is sanitized inside repo directory.
      final sanitizedId = await repo.saveSession(
        _sampleSession(id: '../evil', createdAtMs: 5000),
      );
      expect(sanitizedId.contains('/'), isFalse);
      expect(sanitizedId.contains('..'), isFalse);
      expect(await repo.loadSession(sanitizedId), isNotNull);

      // Deterministic tie-breaking on equal createdAtMs.
      await repo.saveSession(
        _sampleSession(id: 'tie_a', createdAtMs: 9000000000000),
      );
      await repo.saveSession(
        _sampleSession(id: 'tie_b', createdAtMs: 9000000000000),
      );
      final listed = await repo.listSessions();
      expect(listed[0].id, 'tie_b');
      expect(listed[1].id, 'tie_a');

      // Pressures round-trip cleanly.
      final loaded = await repo.loadSession('tie_a');
      expect(loaded!.records.first.marks.first.pressures, [0.3, 0.8]);
    });

    test('enforces max 20 sessions cap, handles corrupt files, and deletes safely',
        () async {
      final root = _createTempDir('moew_hist_prune_');
      final repo = ReviewHistoryRepository(directoryProvider: () => root);

      for (var i = 1; i <= 25; i++) {
        await repo.saveSession(
          _sampleSession(
            id: 's_${i.toString().padLeft(2, '0')}',
            createdAtMs: i * 1000,
          ),
        );
      }

      final sessions = await repo.listSessions();
      expect(sessions.length, ReviewHistoryRepository.maxSessions);
      expect(sessions.first.id, 's_25');
      expect(sessions.last.id, 's_06');
      for (var i = 1; i <= 5; i++) {
        expect(
          await repo.loadSession('s_${i.toString().padLeft(2, '0')}'),
          isNull,
        );
      }

      // Corrupt JSON, non-Map JSON, and non-JSON files do not crash listSessions/loadSession.
      final histDir = Directory(
        '${root.path}${Platform.pathSeparator}moewdoodle_review_history',
      );
      await File('${histDir.path}${Platform.pathSeparator}corrupt.json')
          .writeAsString('{broken');
      await File('${histDir.path}${Platform.pathSeparator}array.json')
          .writeAsString('[1, 2, 3]');
      await File('${histDir.path}${Platform.pathSeparator}notes.txt')
          .writeAsString('ignore me');

      final afterCorrupt = await repo.listSessions();
      expect(afterCorrupt.length, 20);
      expect(await repo.loadSession('corrupt'), isNull);
      expect(await repo.loadSession('missing'), isNull);
      expect(await repo.loadSession(''), isNull);

      await repo.deleteSession('s_25');
      expect(await repo.loadSession('s_25'), isNull);
      expect((await repo.listSessions()).length, 19);
      await repo.deleteSession('missing');
      await repo.deleteSession('');
    });

    test('concurrent same-ID saveSession() calls never corrupt session JSON',
        () async {
      final root = _createTempDir('moew_hist_same_id_');
      final repo = ReviewHistoryRepository(directoryProvider: () => root);
      final histDir = Directory(
        '${root.path}${Platform.pathSeparator}moewdoodle_review_history',
      );
      final sessionFile = File(
        '${histDir.path}${Platform.pathSeparator}shared_session.json',
      );

      for (var trial = 0; trial < 5; trial++) {
        await Future.wait(
          List.generate(
            25,
            (i) => repo.saveSession(
              _sampleSession(
                id: 'shared_session',
                createdAtMs: 10000 + trial * 100 + i,
                word: '词_${trial}_$i',
              ),
            ),
          ),
        );

        final raw = await sessionFile.readAsString();
        final decoded = jsonDecode(raw);
        expect(decoded, isA<Map<String, dynamic>>());

        final loaded = await repo.loadSession('shared_session');
        expect(loaded, isNotNull);
        expect(loaded!.records.first.word, startsWith('词_${trial}_'));
      }

      final leftoverTmps = histDir
          .listSync()
          .where((e) => e.path.endsWith('.tmp'))
          .toList();
      expect(leftoverTmps, isEmpty);
    });
  });

  group('WordBankRepository', () {
    test('categories, entries, aliasesFor, findEntry, and drawChoices guards', () {
      final repo = WordBankRepository();

      expect(
        WordBankRepository.categoryNames,
        equals(['全部', '成语', '小吃', '动物', '日常', '水果', '运动', '自然', '趣味']),
      );
      expect(repo.entriesForCategory('全部').length, 289);
      expect(repo.entriesForCategory('不存在分类'), isEmpty);

      final aliases = repo.aliasesFor('猕猴桃');
      expect(aliases, ['奇异果']);
      expect(() => aliases.add('extra'), throwsUnsupportedError);
      expect(repo.aliasesFor('不存在词'), isEmpty);

      final cat = repo.findEntry('小猫');
      expect(cat, isNotNull);
      expect(cat!.category, '动物');
      expect(cat.aliases, containsAll(['猫', '猫咪']));
      expect(repo.findEntry('不存在词'), isNull);

      expect(repo.drawChoices('水果', count: 0), isEmpty);
      expect(repo.drawChoices('水果', count: -1), isEmpty);
      expect(repo.drawChoices('不存在分类', count: 3), isEmpty);

      // Exhaustion resets pool and still returns requested count.
      final allFruit = repo.entriesForCategory('水果');
      final used = allFruit.take(allFruit.length - 1).map((e) => e.word).toSet();
      final drawn = repo.drawChoices('水果', count: 3, usedWords: used);
      expect(drawn.length, 3);
    });
  });
}
