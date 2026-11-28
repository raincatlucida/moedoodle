import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/repositories/review_history_repository.dart';
import 'package:moewdoodle/data/repositories/word_bank_repository.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';
import 'package:moewdoodle/domain/models/match_state.dart';
import 'package:moewdoodle/domain/models/review_session.dart';
import 'package:moewdoodle/domain/models/stroke.dart';

void main() {
  group('StrokeMark vector math & 4-brush constraint', () {
    test('drawableBrushes contains 7 brushes [0, 1, 2, 3, 4, 6, 7]', () {
      expect(
        BrushStyle.drawableBrushes.map((b) => b.id).toList(),
        equals([0, 1, 2, 3, 4, 6, 7]),
      );
    });

    test('simplifyPoints reduces collinear points and preserves corners', () {
      final collinear = [
        const Offset(0.0, 0.0),
        const Offset(0.25, 0.25),
        const Offset(0.5, 0.5),
        const Offset(1.0, 1.0),
      ];
      final simplified = StrokeMark.simplifyPoints(collinear, epsilon: 0.002);
      expect(simplified.length, 2);
      expect(simplified.first, const Offset(0.0, 0.0));
      expect(simplified.last, const Offset(1.0, 1.0));
    });

    test('smoothPoints generates dense curve points', () {
      final curve = [
        const Offset(0.1, 0.2),
        const Offset(0.3, 0.6),
        const Offset(0.7, 0.4),
        const Offset(0.9, 0.8),
      ];
      final smoothed = StrokeMark.smoothPoints(curve, subdivisions: 4);
      expect(smoothed.length, greaterThan(curve.length));
      expect(smoothed.first, curve.first);
      expect(smoothed.last, curve.last);
    });
  });

  group('MatchState & WordBankRepository', () {
    test('isGuessCorrect matches exact word, aliases, and whitespace', () {
      const state = MatchState(
        currentWord: '猕猴桃',
        acceptedAliases: ['奇异果'],
      );
      expect(state.isGuessCorrect(' 猕猴桃 '), isTrue);
      expect(state.isGuessCorrect('奇异果'), isTrue);
      expect(state.isGuessCorrect('苹果'), isFalse);
    });

    test('drawChoices avoids repeats until pool exhausted', () {
      final repo = WordBankRepository();
      final used = <String>{};
      final first = repo.drawChoices('水果', count: 3, usedWords: used);
      expect(first.length, 3);
      used.addAll(first.map((e) => e.word));
      final second = repo.drawChoices('水果', count: 3, usedWords: used);
      expect(second.any((e) => used.contains(e.word)), isFalse);
    });
  });

  group('Ipv4MatchService strict IPv4 validation', () {
    test('accepts valid IPv4 and port, rejects IPv6 and out-of-range ports', () {
      expect(Ipv4MatchService.isValidIpv4('127.0.0.1'), isTrue);
      expect(Ipv4MatchService.isValidIpv4('192.168.1.25'), isTrue);
      expect(Ipv4MatchService.isValidIpv4('::1'), isFalse);
      expect(Ipv4MatchService.isValidIpv4('240e::1'), isFalse);

      final ep = Ipv4MatchService.parseIpv4Endpoint('192.168.1.10:8888');
      expect(ep, isNotNull);
      expect(ep!.host, '192.168.1.10');
      expect(ep.port, 8888);

      expect(Ipv4MatchService.parseIpv4Endpoint('[240e::1]:7777'), isNull);
      expect(Ipv4MatchService.parseIpv4Endpoint('127.0.0.1:80'), isNull);
    });
  });

  group('Persistence repositories', () {
    test('ReviewHistoryRepository saves, lists newest-first, loads, and deletes', () async {
      final tempDir = await Directory.systemTemp.createTemp('moew_hist_');
      try {
        final repo = ReviewHistoryRepository(directoryPath: tempDir.path);
        final mark = StrokeMark(
          style: BrushStyle.glow,
          colorValue: 0xFF67DFBD,
          width: 8.0,
          points: const [Offset(0.1, 0.1), Offset(0.5, 0.5)],
        );
        await repo.saveSession(ReviewSession(
          id: 's1',
          createdAtMs: 1000,
          mode: 'practice',
          title: '练习1',
          fixedQuestions: true,
          records: [
            ReviewRecord(turn: 1, round: 1, word: '小猫', painter: '甲', marks: [mark]),
          ],
        ));
        await repo.saveSession(ReviewSession(
          id: 's2',
          createdAtMs: 2000,
          mode: 'match',
          title: '对局2',
          fixedQuestions: true,
          records: [
            ReviewRecord(turn: 1, round: 1, word: '太阳', painter: '乙', marks: [mark]),
          ],
        ));

        final list = await repo.listSessions();
        expect(list.length, 2);
        expect(list.first.id, 's2');

        final loaded = await repo.loadSession('s1');
        expect(loaded, isNotNull);
        expect(loaded!.records.first.marks.first.style, BrushStyle.glow);

        await repo.deleteSession('s1');
        await repo.deleteSession('s2');
        expect(await repo.listSessions(), isEmpty);
      } finally {
        await tempDir.delete(recursive: true);
      }
    });

    test('BrushSettingsRepository migrates legacy brush styles to 0', () async {
      final tempDir = await Directory.systemTemp.createTemp('moew_cfg_');
      try {
        final file = File('${tempDir.path}/cfg.json');
        await file.writeAsString('{"brush_style_id": 3, "custom_port": 7788}');
        final repo = BrushSettingsRepository(filePath: file.path);
        final loaded = await repo.load();
        expect(loaded.brushStyleId, 0);
        expect(loaded.customPort, 7788);
      } finally {
        await tempDir.delete(recursive: true);
      }
    });
  });
}
