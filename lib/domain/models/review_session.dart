import 'stroke.dart';

class ReviewRecord {
  const ReviewRecord({
    required this.turn,
    required this.round,
    required this.word,
    required this.painter,
    required this.marks,
  });

  final int turn;
  final int round;
  final String word;
  final String painter;
  final List<StrokeMark> marks;

  Map<String, dynamic> toJson() => {
        'turn': turn,
        'round': round,
        'word': word,
        'painter': painter,
        'marks': marks.map((m) => m.toJson()).toList(),
      };

  factory ReviewRecord.fromJson(Map<String, dynamic> json) {
    final rawMarks = json['marks'] as List<dynamic>? ?? const [];
    return ReviewRecord(
      turn: (json['turn'] as num?)?.toInt() ?? 1,
      round: (json['round'] as num?)?.toInt() ?? 1,
      word: json['word'] as String? ?? '',
      painter: json['painter'] as String? ?? '画手',
      marks: rawMarks
          .whereType<Map<String, dynamic>>()
          .map(StrokeMark.fromJson)
          .toList(),
    );
  }
}

class ReviewSession {
  const ReviewSession({
    required this.id,
    required this.createdAtMs,
    required this.mode,
    required this.title,
    required this.fixedQuestions,
    required this.records,
  });

  final String id;
  final int createdAtMs;
  final String mode; // 'practice' | 'match'
  final String title;
  final bool fixedQuestions;
  final List<ReviewRecord> records;

  Map<String, dynamic> toJson() => {
        'id': id,
        'created_at': createdAtMs,
        'mode': mode,
        'title': title,
        'fixed_questions': fixedQuestions,
        'records': records.map((r) => r.toJson()).toList(),
      };

  factory ReviewSession.fromJson(Map<String, dynamic> json) {
    final rawRecords = json['records'] as List<dynamic>? ?? const [];
    return ReviewSession(
      id: json['id'] as String? ?? '',
      createdAtMs: (json['created_at'] as num?)?.toInt() ?? 0,
      mode: json['mode'] as String? ?? 'practice',
      title: json['title'] as String? ?? '',
      fixedQuestions: json['fixed_questions'] as bool? ?? false,
      records: rawRecords
          .whereType<Map<String, dynamic>>()
          .map(ReviewRecord.fromJson)
          .toList(),
    );
  }
}
