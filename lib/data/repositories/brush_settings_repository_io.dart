import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart' show visibleForTesting;

/// 解析可写的持久化应用数据根目录，不可写或无环境变量时安全回退到系统临时目录。
Directory resolveMoewDoodleAppDataDirectory({
  @visibleForTesting Map<String, String>? environment,
  @visibleForTesting String? operatingSystem,
  @visibleForTesting Directory? systemTempDirectory,
  @visibleForTesting bool Function(Directory dir)? writabilityCheck,
}) {
  final env = environment ?? Platform.environment;
  final os = operatingSystem ?? Platform.operatingSystem;
  final tempBase = systemTempDirectory ?? Directory.systemTemp;
  final isWritable = writabilityCheck ?? _ensureDirectoryWritable;

  String join(String a, String b) {
    if (a.endsWith('/') || a.endsWith('\\')) return '$a$b';
    final sep = os == 'windows' && a.contains('\\') && !a.contains('/')
        ? '\\'
        : Platform.pathSeparator;
    return '$a$sep$b';
  }

  final candidates = <Directory>[];
  final home = env['HOME']?.trim() ?? '';

  switch (os) {
    case 'macos':
      if (home.isNotEmpty) {
        candidates.add(
          Directory(
            join(join(join(home, 'Library'), 'Application Support'), 'moewdoodle'),
          ),
        );
        candidates.add(Directory(join(home, '.moewdoodle')));
      }
    case 'linux':
      final xdg = env['XDG_DATA_HOME']?.trim() ?? '';
      if (xdg.isNotEmpty) {
        candidates.add(Directory(join(xdg, 'moewdoodle')));
      }
      if (home.isNotEmpty) {
        candidates.add(
          Directory(join(join(join(home, '.local'), 'share'), 'moewdoodle')),
        );
        candidates.add(Directory(join(home, '.moewdoodle')));
      }
    case 'windows':
      final appData = env['APPDATA']?.trim() ?? '';
      final localAppData = env['LOCALAPPDATA']?.trim() ?? '';
      final userProfile = env['USERPROFILE']?.trim() ?? '';
      if (appData.isNotEmpty) {
        candidates.add(Directory(join(appData, 'moewdoodle')));
      }
      if (localAppData.isNotEmpty) {
        candidates.add(Directory(join(localAppData, 'moewdoodle')));
      }
      if (userProfile.isNotEmpty) {
        candidates.add(Directory(join(userProfile, '.moewdoodle')));
      }
    case 'android':
      final tempName =
          tempBase.uri.pathSegments.where((s) => s.isNotEmpty).lastOrNull;
      if (tempName == 'cache' || tempName == 'code_cache') {
        candidates.add(
          Directory(join(join(tempBase.parent.path, 'files'), 'moewdoodle')),
        );
      }
      candidates.add(
        Directory('/data/user/0/com.moewdoodle.moewdoodle/files/moewdoodle'),
      );
      candidates.add(
        Directory('/data/data/com.moewdoodle.moewdoodle/files/moewdoodle'),
      );
      if (home.isNotEmpty && home != '/') {
        candidates.add(Directory(join(home, '.moewdoodle')));
      }
    default:
      if (home.isNotEmpty) {
        candidates.add(Directory(join(home, '.moewdoodle')));
      }
  }

  for (final dir in candidates) {
    if (isWritable(dir)) return dir;
  }

  final fallback = Directory(join(tempBase.path, 'moewdoodle'));
  isWritable(fallback);
  return fallback;
}

bool _ensureDirectoryWritable(Directory dir) {
  try {
    dir.createSync(recursive: true);
    final probe = File(
      '${dir.path}${Platform.pathSeparator}.probe_${pid}_${DateTime.now().microsecondsSinceEpoch}',
    );
    probe.writeAsStringSync('ok', flush: true);
    if (probe.existsSync()) probe.deleteSync();
    return true;
  } catch (_) {
    return false;
  }
}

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
        'display_name': displayName,
        'custom_port': customPort,
        'last_host_address': lastHostAddress,
        'brush_style_id': brushStyleId,
        'brush_width': brushWidth,
        'reduce_motion': reduceMotion,
        'sound_enabled': soundEnabled,
        'stylus_only': stylusOnly,
        'auth_token': authToken,
        'dark_mode': darkMode,
      };

  factory BrushSettingsData.fromJson(Map<String, dynamic> json) {
    final rawStyleNum = json['brush_style_id'];
    final rawStyle = rawStyleNum is num &&
            rawStyleNum.isFinite &&
            rawStyleNum >= 0 &&
            rawStyleNum <= 7
        ? rawStyleNum.toInt()
        : 0;
    final safeStyle = const [0, 1, 6, 7].contains(rawStyle) ? rawStyle : 0;
    final rawName =
        json['display_name'] is String ? (json['display_name'] as String).trim() : '';
    final rawPortNum = json['custom_port'];
    final safePort = rawPortNum is num && rawPortNum.isFinite
        ? rawPortNum.clamp(1024, 65535).toInt()
        : 7777;
    final rawHost = json['last_host_address'] is String
        ? json['last_host_address'] as String
        : '127.0.0.1:7777';
    final rawWidthNum = json['brush_width'];
    final rawWidth = rawWidthNum is num ? rawWidthNum.toDouble() : 7.0;
    final safeWidth = rawWidth.isFinite ? rawWidth.clamp(2.0, 32.0) : 7.0;
    return BrushSettingsData(
      displayName: rawName.isNotEmpty ? rawName : '小画家',
      customPort: safePort,
      lastHostAddress: rawHost,
      brushStyleId: safeStyle,
      brushWidth: safeWidth,
      reduceMotion:
          json['reduce_motion'] is bool ? json['reduce_motion'] as bool : false,
      soundEnabled:
          json['sound_enabled'] is bool ? json['sound_enabled'] as bool : true,
      stylusOnly:
          json['stylus_only'] is bool ? json['stylus_only'] as bool : false,
      authToken: json['auth_token'] is String ? json['auth_token'] as String : '',
      darkMode: json['dark_mode'] is bool
          ? json['dark_mode'] as bool
          : (json['darkMode'] is bool ? json['darkMode'] as bool : true),
    );
  }
}

class BrushSettingsRepository {
  static int _tmpSeq = 0;

  BrushSettingsRepository({
    String? filePath,
    Directory Function()? directoryProvider,
  })  : _explicitFilePath = filePath,
        _dirProvider = directoryProvider;

  final String? _explicitFilePath;
  final Directory Function()? _dirProvider;
  String? _cachedFilePath;
  Future<void> _writeChain = Future<void>.value();

  String get _filePath {
    if (_explicitFilePath != null) return _explicitFilePath;
    return _cachedFilePath ??=
        '${(_dirProvider ?? resolveMoewDoodleAppDataDirectory)().path}'
        '${Platform.pathSeparator}moewdoodle_settings.json';
  }

  Future<BrushSettingsData> load() async {
    try {
      final file = File(_filePath);
      if (!await file.exists()) return const BrushSettingsData();
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is Map<String, dynamic>) {
        return BrushSettingsData.fromJson(decoded);
      }
    } catch (_) {
      // 损坏的配置文件回退到默认值。
    }
    return const BrushSettingsData();
  }

  Future<void> save(BrushSettingsData data) {
    final next = _writeChain.then((_) => _writeSettingsAtomically(data));
    _writeChain = next.then<void>((_) {}, onError: (_) {});
    return next;
  }

  Future<void> _writeSettingsAtomically(BrushSettingsData data) async {
    final file = File(_filePath);
    await file.parent.create(recursive: true);
    final encoded = jsonEncode(data.toJson());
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
  }
}
