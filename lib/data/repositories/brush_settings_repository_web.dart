import 'dart:convert';
import 'package:web/web.dart' as web;

class BrushSettingsData {
  const BrushSettingsData({
    this.displayName = '小画家',
    this.customPort = 7777,
    this.lastHostAddress = '127.0.0.1:7777',
    this.brushStyleId = 0,
    this.brushWidth = 7.0,
    this.reduceMotion = false,
    this.soundEnabled = true,
    this.stylusOnly = false,
    this.authToken = '',
    this.darkMode = true,
  });

  final String displayName;
  final int customPort;
  final String lastHostAddress;
  final int brushStyleId;
  final double brushWidth;
  final bool reduceMotion;
  final bool soundEnabled;
  final bool stylusOnly;
  final String authToken;
  final bool darkMode;

  BrushSettingsData copyWith({
    String? displayName,
    int? customPort,
    String? lastHostAddress,
    int? brushStyleId,
    double? brushWidth,
    bool? reduceMotion,
    bool? soundEnabled,
    bool? stylusOnly,
    String? authToken,
    bool? darkMode,
  }) {
    return BrushSettingsData(
      displayName: displayName ?? this.displayName,
      customPort: customPort ?? this.customPort,
      lastHostAddress: lastHostAddress ?? this.lastHostAddress,
      brushStyleId: brushStyleId ?? this.brushStyleId,
      brushWidth: brushWidth ?? this.brushWidth,
      reduceMotion: reduceMotion ?? this.reduceMotion,
      soundEnabled: soundEnabled ?? this.soundEnabled,
      stylusOnly: stylusOnly ?? this.stylusOnly,
      authToken: authToken ?? this.authToken,
      darkMode: darkMode ?? this.darkMode,
    );
  }

  Map<String, dynamic> toJson() => {
        'displayName': displayName,
        'customPort': customPort,
        'lastHostAddress': lastHostAddress,
        'brushStyleId': brushStyleId,
        'brushWidth': brushWidth,
        'reduceMotion': reduceMotion,
        'soundEnabled': soundEnabled,
        'stylusOnly': stylusOnly,
        'authToken': authToken,
        'darkMode': darkMode,
      };

  factory BrushSettingsData.fromJson(Map<String, dynamic> json) {
    final rawStyle = (json['brushStyleId'] as num?)?.toInt() ?? 0;
    const allowedStyles = {0, 1, 2, 3, 4, 6, 7};
    final safeStyle = allowedStyles.contains(rawStyle) ? rawStyle : 0;
    final rawWidth = (json['brushWidth'] as num?)?.toDouble() ?? 7.0;
    final safeWidth =
        (rawWidth.isFinite ? rawWidth : 7.0).clamp(2.0, 32.0).toDouble();
    final rawPort = (json['customPort'] as num?)?.toInt() ?? 7777;
    final safePort = rawPort.clamp(1024, 65535);
    return BrushSettingsData(
      displayName: (json['displayName'] as String?)?.trim().isNotEmpty == true
          ? (json['displayName'] as String).trim()
          : '小画家',
      customPort: safePort,
      lastHostAddress:
          (json['lastHostAddress'] as String?) ?? '127.0.0.1:7777',
      brushStyleId: safeStyle,
      brushWidth: safeWidth,
      reduceMotion: json['reduceMotion'] as bool? ?? false,
      soundEnabled: json['soundEnabled'] as bool? ?? true,
      stylusOnly: json['stylusOnly'] as bool? ?? false,
      authToken: (json['authToken'] as String?) ?? '',
      darkMode: json['darkMode'] as bool? ?? (json['dark_mode'] as bool? ?? true),
    );
  }
}

class BrushSettingsRepository {
  static const String _storageKey = 'moewdoodle_settings_v1';

  Future<BrushSettingsData> load() async {
    try {
      final raw = web.window.localStorage.getItem(_storageKey);
      if (raw == null || raw.isEmpty) return const BrushSettingsData();
      final decoded = jsonDecode(raw);
      if (decoded is Map<String, dynamic>) {
        return BrushSettingsData.fromJson(decoded);
      }
    } catch (_) {}
    return const BrushSettingsData();
  }

  Future<void> save(BrushSettingsData data) async {
    try {
      web.window.localStorage.setItem(_storageKey, jsonEncode(data.toJson()));
    } catch (_) {}
  }
}
