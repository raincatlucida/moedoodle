import 'package:flutter/services.dart';

/// 轻量级系统音效反馈（遵循用户 soundEnabled 设置）。
class SoundFx {
  const SoundFx._();

  static void click({required bool enabled}) {
    if (!enabled) return;
    SystemSound.play(SystemSoundType.click);
  }

  static void alert({required bool enabled}) {
    if (!enabled) return;
    SystemSound.play(SystemSoundType.alert);
  }
}
