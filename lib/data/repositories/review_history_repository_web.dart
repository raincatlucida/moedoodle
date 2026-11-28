import 'dart:convert';
import 'package:web/web.dart' as web;

import '../../domain/models/review_session.dart';

class ReviewHistoryRepository {
  static const int maxSessions = 20;
  static const String _storageKey = 'moewdoodle_review_history_v1';

  Future<List<ReviewSession>> _readAll() async {
    try {
      final raw = web.window.localStorage.getItem(_storageKey);
      if (raw == null || raw.isEmpty) return [];
      final decoded = jsonDecode(raw);
      if (decoded is List) {
        return decoded
            .whereType<Map<String, dynamic>>()
            .map(ReviewSession.fromJson)
            .toList();
      }
    } catch (_) {}
    return [];
  }

  Future<void> _writeAll(List<ReviewSession> list) async {
    try {
      web.window.localStorage.setItem(
        _storageKey,
        jsonEncode(list.map((s) => s.toJson()).toList()),
      );
    } catch (_) {}
  }

  Future<String> saveSession(ReviewSession session) async {
    if (session.records.isEmpty) return '';
    final list = await _readAll();
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final id = session.id.isNotEmpty
        ? session.id
        : '${nowMs}_${session.records.length}';
    final normalized = ReviewSession(
      id: id,
      createdAtMs: session.createdAtMs > 0 ? session.createdAtMs : nowMs,
      mode: session.mode,
      title: session.title,
      fixedQuestions: session.fixedQuestions,
      records: session.records,
    );
    list.removeWhere((s) => s.id == id);
    list.insert(0, normalized);
    if (list.length > maxSessions) {
      list.removeRange(maxSessions, list.length);
    }
    await _writeAll(list);
    return id;
  }

  Future<List<ReviewSession>> listSessions() async {
    final list = await _readAll();
    list.sort((a, b) => b.createdAtMs.compareTo(a.createdAtMs));
    return list;
  }

  Future<ReviewSession?> loadSession(String id) async {
    final list = await _readAll();
    return list.where((s) => s.id == id).firstOrNull;
  }

  Future<void> deleteSession(String id) async {
    final list = await _readAll();
    list.removeWhere((s) => s.id == id);
    await _writeAll(list);
  }
}
