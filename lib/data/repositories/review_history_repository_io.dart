import 'dart:convert';
import 'dart:io';

import '../../domain/models/review_session.dart';
import 'brush_settings_repository.dart';

class _StoredReviewEntry {
  const _StoredReviewEntry(this.file, this.session);

  final File file;
  final ReviewSession session;
}

class ReviewHistoryRepository {
  static const int maxSessions = 20;
  static int _autoIdSeq = 0;
  static int _tmpSeq = 0;
  static final RegExp _unsafeIdChars = RegExp(r'[^a-zA-Z0-9_\-]');

  ReviewHistoryRepository({
    String? directoryPath,
    Directory Function()? directoryProvider,
  })  : _explicitDirectoryPath = directoryPath,
        _dirProvider = directoryProvider;

  final String? _explicitDirectoryPath;
  final Directory Function()? _dirProvider;
  String? _cachedDirectoryPath;
  Future<void> _writeChain = Future<void>.value();

  String get _directoryPath {
    if (_explicitDirectoryPath != null) return _explicitDirectoryPath;
    return _cachedDirectoryPath ??=
        '${(_dirProvider ?? resolveMoewDoodleAppDataDirectory)().path}'
        '${Platform.pathSeparator}moewdoodle_review_history';
  }

  String _safeId(String id) => id.replaceAll(_unsafeIdChars, '_');

  Future<T> _serializeWrite<T>(Future<T> Function() action) {
    final next = _writeChain.then((_) => action());
    _writeChain = next.then<void>((_) {}, onError: (_) {});
    return next;
  }

  Future<String> saveSession(ReviewSession session) {
    if (session.records.isEmpty) return Future<String>.value('');
    return _serializeWrite(() async {
      final dir = Directory(_directoryPath);
      await dir.create(recursive: true);
      final nowMs = DateTime.now().millisecondsSinceEpoch;
      final id = session.id.isNotEmpty
          ? _safeId(session.id)
          : '${nowMs}_${session.records.length}_${_autoIdSeq++}';
      if (id.isEmpty) return '';
      final normalized = ReviewSession(
        id: id,
        createdAtMs: session.createdAtMs > 0 ? session.createdAtMs : nowMs,
        mode: session.mode,
        title: session.title,
        fixedQuestions: session.fixedQuestions,
        records: session.records,
      );
      final file = File('${dir.path}${Platform.pathSeparator}$id.json');
      final encoded = jsonEncode(normalized.toJson());
      final tmpFile = File('${file.path}.${pid}_${_tmpSeq++}.tmp');
      try {
        await tmpFile.writeAsString(encoded, flush: true);
        await tmpFile.rename(file.path);
      } catch (_) {
        await file.writeAsString(encoded, flush: true);
      } finally {
        if (await tmpFile.exists()) {
          try {
            await tmpFile.delete();
          } catch (_) {}
        }
      }
      await _pruneOldSessions();
      return id;
    });
  }

  Future<List<_StoredReviewEntry>> _readAllEntries() async {
    final dir = Directory(_directoryPath);
    if (!await dir.exists()) return const [];
    final entries = <_StoredReviewEntry>[];
    await for (final entity in dir.list()) {
      if (entity is File && entity.path.endsWith('.json')) {
        try {
          final decoded = jsonDecode(await entity.readAsString());
          if (decoded is Map<String, dynamic>) {
            final session = ReviewSession.fromJson(decoded);
            if (session.records.isNotEmpty) {
              entries.add(_StoredReviewEntry(entity, session));
            }
          }
        } catch (_) {
          // 跳过损坏文件。
        }
      }
    }
    entries.sort((a, b) {
      final cmp = b.session.createdAtMs.compareTo(a.session.createdAtMs);
      if (cmp != 0) return cmp;
      final idCmp = b.session.id.compareTo(a.session.id);
      return idCmp != 0 ? idCmp : b.file.path.compareTo(a.file.path);
    });
    return entries;
  }

  Future<List<ReviewSession>> listSessions() async {
    final entries = await _readAllEntries();
    return entries.map((e) => e.session).toList();
  }

  Future<ReviewSession?> loadSession(String id) async {
    if (id.isEmpty) return null;
    final safeId = _safeId(id);
    if (safeId.isEmpty) return null;
    final file = File('$_directoryPath${Platform.pathSeparator}$safeId.json');
    if (!await file.exists()) return null;
    try {
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is Map<String, dynamic>) {
        return ReviewSession.fromJson(decoded);
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  Future<void> deleteSession(String id) {
    if (id.isEmpty) return Future<void>.value();
    final safeId = _safeId(id);
    if (safeId.isEmpty) return Future<void>.value();
    return _serializeWrite(() async {
      final file = File('$_directoryPath${Platform.pathSeparator}$safeId.json');
      if (await file.exists()) {
        await file.delete();
      }
    });
  }

  Future<void> _pruneOldSessions() async {
    final entries = await _readAllEntries();
    if (entries.length <= maxSessions) return;
    for (var i = maxSessions; i < entries.length; i++) {
      try {
        if (await entries[i].file.exists()) {
          await entries[i].file.delete();
        }
      } catch (_) {}
    }
  }
}
