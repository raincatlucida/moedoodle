import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../../../data/repositories/word_bank_repository.dart';
import '../../../../domain/models/match_state.dart';
import '../../../../domain/models/stroke.dart';
import '../../../core/app_theme.dart';
import '../../../core/image_exporter.dart';
import '../../../core/moew_motion.dart';
import '../view_models/studio_view_model.dart';
import 'dynamic_island_chat.dart';
import 'review_replay_dialog.dart';
import 'sketch_canvas.dart';

class StudioPage extends StatelessWidget {
  const StudioPage({super.key, required this.viewModel});

  final StudioViewModel viewModel;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: viewModel,
      builder: (context, _) {
        return CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.keyZ, meta: true):
                viewModel.undo,
            const SingleActivator(LogicalKeyboardKey.keyZ, control: true):
                viewModel.undo,
            const SingleActivator(
              LogicalKeyboardKey.keyZ,
              meta: true,
              shift: true,
            ): viewModel.redo,
            const SingleActivator(
              LogicalKeyboardKey.keyZ,
              control: true,
              shift: true,
            ): viewModel.redo,
          },
          child: Focus(
            autofocus: true,
            child: Scaffold(
          body: SafeArea(
            child: Stack(
              children: [
                LayoutBuilder(
                  builder: (context, constraints) {
                    final sidebarWidth =
                        constraints.maxWidth < 760 ? 196.0 : 240.0;
                    return Row(
                      children: [
                        Expanded(
                          flex: 4,
                          child: Padding(
                            padding: const EdgeInsets.fromLTRB(12, 54, 8, 12),
                            child: Column(
                              children: [
                                _buildTopBar(context),
                                const SizedBox(height: 8),
                                Expanded(
                                  child: Center(
                                    child: Stack(
                                      children: [
                                        ListenableBuilder(
                                          listenable:
                                              viewModel.activeStrokeRevision,
                                          builder: (_, _) => SketchCanvas(
                                            marks: viewModel.marks,
                                            activePoints: viewModel.activePoints,
                                            activePressures:
                                                viewModel.activePressures,
                                            activeStyle: viewModel.brushStyle,
                                            activeColor: viewModel.brushColor,
                                            activeWidth: viewModel.brushWidth,
                                            smoothing: viewModel.smoothing,
                                            zoom: viewModel.zoom,
                                            panOffset: viewModel.panOffset,
                                            panMode: viewModel.panMode,
                                            eyedropperMode:
                                                viewModel.eyedropperMode,
                                            guideMode: viewModel.guideMode,
                                            stylusOnly:
                                                viewModel.settings.stylusOnly,
                                            onStrokeStart: (pt, p) => viewModel
                                                .startStroke(pt, pressure: p),
                                            onStrokeUpdate: (pt, p) =>
                                                viewModel.appendStrokePoint(pt,
                                                    pressure: p),
                                            onStrokeEnd: viewModel.endStroke,
                                            onStrokeCancel:
                                                viewModel.cancelActiveStroke,
                                            onViewportChanged:
                                                viewModel.updateViewport,
                                            onColorPicked:
                                                viewModel.pickColorFromCanvas,
                                            onSelectBrush: () => viewModel
                                                .selectBrush(BrushStyle.round),
                                            onSelectEraser: () => viewModel
                                                .selectBrush(BrushStyle.eraser),
                                            onSelectFill: () => viewModel
                                                .selectBrush(BrushStyle.fill),
                                            onToggleEyedropper:
                                                viewModel.toggleEyedropper,
                                            onUndo: viewModel.undo,
                                            onRedo: viewModel.redo,
                                          ),
                                        ),
                                        if (viewModel.zoom != 1.0 ||
                                            viewModel.panOffset != Offset.zero ||
                                            viewModel.panMode)
                                          Positioned(
                                            right: 12,
                                            bottom: 12,
                                            child: Material(
                                              color: AppTheme.surfaceOf(context)
                                                  .withValues(alpha: 0.92),
                                              borderRadius:
                                                  BorderRadius.circular(20),
                                              child: Padding(
                                                padding:
                                                    const EdgeInsets.symmetric(
                                                  horizontal: 8,
                                                  vertical: 4,
                                                ),
                                                child: Row(
                                                  mainAxisSize:
                                                      MainAxisSize.min,
                                                  children: [
                                                    IconButton(
                                                      tooltip: '画板左移',
                                                      visualDensity:
                                                          VisualDensity.compact,
                                                      icon: const Icon(
                                                        Icons
                                                            .keyboard_arrow_left_rounded,
                                                        size: 18,
                                                      ),
                                                      onPressed: () =>
                                                          viewModel.panBy(
                                                        const Offset(48, 0),
                                                      ),
                                                    ),
                                                    IconButton(
                                                      tooltip: '画板上移',
                                                      visualDensity:
                                                          VisualDensity.compact,
                                                      icon: const Icon(
                                                        Icons
                                                            .keyboard_arrow_up_rounded,
                                                        size: 18,
                                                      ),
                                                      onPressed: () =>
                                                          viewModel.panBy(
                                                        const Offset(0, 48),
                                                      ),
                                                    ),
                                                    IconButton(
                                                      tooltip: '画板下移',
                                                      visualDensity:
                                                          VisualDensity.compact,
                                                      icon: const Icon(
                                                        Icons
                                                            .keyboard_arrow_down_rounded,
                                                        size: 18,
                                                      ),
                                                      onPressed: () =>
                                                          viewModel.panBy(
                                                        const Offset(0, -48),
                                                      ),
                                                    ),
                                                    IconButton(
                                                      tooltip: '画板右移',
                                                      visualDensity:
                                                          VisualDensity.compact,
                                                      icon: const Icon(
                                                        Icons
                                                            .keyboard_arrow_right_rounded,
                                                        size: 18,
                                                      ),
                                                      onPressed: () =>
                                                          viewModel.panBy(
                                                        const Offset(-48, 0),
                                                      ),
                                                    ),
                                                    TextButton.icon(
                                                      onPressed: viewModel
                                                          .resetViewport,
                                                      icon: const Icon(
                                                        Icons
                                                            .center_focus_strong_rounded,
                                                        size: 16,
                                                      ),
                                                      label: Text(
                                                        '${(viewModel.zoom * 100).round()}% · 复原',
                                                      ),
                                                    ),
                                                  ],
                                                ),
                                              ),
                                            ),
                                          ),
                                      ],
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                        SizedBox(
                          width: sidebarWidth,
                          child: _buildSidebar(context),
                        ),
                      ],
                    );
                  },
                ),
                DynamicIslandChat(
                  viewModel: viewModel,
                  reduceMotion: viewModel.settings.reduceMotion,
                ),
                AnimatedSwitcher(
                  duration: MoewMotion.resolve(
                    const Duration(milliseconds: 260),
                    reduceMotion: viewModel.settings.reduceMotion,
                  ),
                  transitionBuilder: MoewMotion.overlayTransition,
                  child: switch (viewModel.mode == StudioMode.multiplayer
                      ? viewModel.matchState.phase
                      : null) {
                    MatchPhase.lobby => _buildLobbyOverlay(context),
                    MatchPhase.choosing => _buildChoosingOverlay(context),
                    MatchPhase.reveal => _buildRevealOverlay(context),
                    MatchPhase.results => _buildResultsOverlay(context),
                    _ => const SizedBox.shrink(),
                  },
                ),
                AnimatedSwitcher(
                  duration: MoewMotion.resolve(
                    const Duration(milliseconds: 260),
                    reduceMotion: viewModel.settings.reduceMotion,
                  ),
                  transitionBuilder: MoewMotion.overlayTransition,
                  child: viewModel.reviewOpen
                      ? _buildReviewOverlay(context)
                      : const SizedBox.shrink(),
                ),
              ],
            ),
          ),
        ),
      ),
    );
      },
    );
  }

  Widget _buildTopBar(BuildContext context) {
    final word = viewModel.matchState.currentWord;
    final seconds = viewModel.matchState.secondsLeft;
    final totalSeconds = viewModel.mode == StudioMode.soloPractice
        ? viewModel.practiceSeconds
        : viewModel.matchConfig.drawSeconds;
    final showCountdown =
        (viewModel.mode == StudioMode.soloPractice && !viewModel.practiceCompleted) ||
            (viewModel.mode == StudioMode.multiplayer &&
                viewModel.matchState.phase == MatchPhase.drawing);
    final progress = totalSeconds > 0
        ? (seconds / totalSeconds).clamp(0.0, 1.0)
        : 0.0;
    final urgent = seconds <= 10;

    final title = switch (viewModel.mode) {
      StudioMode.freeDraw => '自由试画',
      StudioMode.soloPractice => viewModel.practiceCompleted
          ? '单人练习完成'
          : '第 ${viewModel.practiceIndex} 题：$word',
      StudioMode.multiplayer =>
        'IPv4 联机 · 在线 ${viewModel.matchState.players.length}/${viewModel.matchConfig.maxPlayers} 人',
    };
    return Row(
      children: [
        IconButton(
          tooltip: '返回主菜单',
          icon: const Icon(Icons.arrow_back_rounded, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        IconButton(
          tooltip: '设置',
          icon: const Icon(Icons.settings_outlined, size: 20),
          onPressed: () => _showStudioSettingsDialog(context),
        ),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            title,
            style: TextStyle(
              fontSize: 16,
              fontWeight: FontWeight.bold,
              color: AppTheme.textPrimaryOf(context),
            ),
            overflow: TextOverflow.ellipsis,
          ),
        ),
        IconButton(
          tooltip: '切换明暗界面',
          icon: Icon(
            AppTheme.isDark(context)
                ? Icons.light_mode_rounded
                : Icons.dark_mode_rounded,
            size: 20,
          ),
          onPressed: () {
            final nextDark = !AppTheme.isDark(context);
            AppTheme.darkModeNotifier.value = nextDark;
            viewModel.updateSettings(
              viewModel.settings.copyWith(darkMode: nextDark),
            );
            if (nextDark &&
                viewModel.brushColor == AppTheme.lightInkDefault) {
              viewModel.selectColor(AppTheme.textPrimary);
            } else if (!nextDark &&
                viewModel.brushColor == AppTheme.textPrimary) {
              viewModel.selectColor(AppTheme.lightInkDefault);
            }
          },
        ),
        if (viewModel.mode == StudioMode.multiplayer &&
            !viewModel.isTeaMode &&
            viewModel.matchState.phase == MatchPhase.drawing) ...[
          IconButton(
            tooltip: '小猫线索提示',
            icon: const Icon(Icons.pets_rounded, size: 19),
            onPressed: viewModel.requestClueHint,
          ),
          IconButton(
            tooltip: '投票跳过本轮',
            icon: const Icon(Icons.skip_next_rounded, size: 20),
            onPressed: viewModel.voteSkipTurn,
          ),
        ],
        if (viewModel.isCloudMode) ...[
          if (viewModel.cloudRoomCode != null)
            IconButton(
              tooltip: '复制邀请链接',
              icon: const Icon(Icons.link_rounded, size: 20),
              onPressed: () async {
                final code = viewModel.cloudRoomCode!;
                final link = '${Uri.base.origin}/?room=$code';
                await Clipboard.setData(ClipboardData(text: link));
                if (!context.mounted) return;
                ScaffoldMessenger.of(context).showSnackBar(
                  SnackBar(content: Text('已复制邀请链接（房号 $code）')),
                );
              },
            ),
          if (viewModel.isHost)
            IconButton(
              tooltip: viewModel.hostOnlyDraw ? '关闭仅房主画' : '开启仅房主画',
              icon: Icon(
                Icons.cast_for_education_rounded,
                size: 20,
                color: viewModel.hostOnlyDraw
                    ? AppTheme.accentOf(context)
                    : null,
              ),
              onPressed: viewModel.toggleHostOnlyDraw,
            ),
          if (!viewModel.isTeaMode)
            IconButton(
              tooltip: '投票重开本局',
              icon: const Icon(Icons.restart_alt_rounded, size: 20),
              onPressed: viewModel.voteRestartMatch,
            ),
          IconButton(
            tooltip: '给画师送小红花',
            icon: const Icon(Icons.local_florist_rounded, size: 20),
            onPressed: viewModel.sendFlower,
          ),
        ],
        PopupMenuButton<bool>(
          enabled: viewModel.marks.isNotEmpty,
          tooltip: '导出高清 PNG',
          icon: const Icon(Icons.download_rounded, size: 20),
          onSelected: (whiteBg) async {
            final msg = await ImageExporter.exportPng(
              viewModel.marks,
              whiteBackground: whiteBg,
            );
            if (!context.mounted) return;
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(content: Text(msg)),
            );
          },
          itemBuilder: (_) => const [
            PopupMenuItem(
              value: true,
              child: Text('导出白底高清 PNG (1600×1200)'),
            ),
            PopupMenuItem(
              value: false,
              child: Text('导出暗色底高清 PNG (1600×1200)'),
            ),
          ],
        ),
        if (showCountdown) ...[
          SizedBox(
            width: 110,
            child: ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: TweenAnimationBuilder<double>(
                tween: Tween<double>(begin: progress, end: progress),
                duration: viewModel.settings.reduceMotion
                    ? Duration.zero
                    : const Duration(milliseconds: 280),
                builder: (_, value, _) => LinearProgressIndicator(
                  value: value,
                  minHeight: 8,
                  backgroundColor: Colors.white12,
                  color: urgent ? Colors.redAccent : AppTheme.accent,
                ),
              ),
            ),
          ),
          const SizedBox(width: 8),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
            decoration: BoxDecoration(
              color: (urgent ? Colors.redAccent : AppTheme.accent)
                  .withValues(alpha: 0.16),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Text(
              '${seconds}s',
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.bold,
                color: urgent ? Colors.redAccent : AppTheme.accent,
              ),
            ),
          ),
        ],
      ],
    );
  }

  Widget _buildSidebar(BuildContext context) {
    final palette = AppTheme.paletteFor(Theme.of(context).brightness);
    final accent = AppTheme.accentOf(context);
    return Container(
      margin: const EdgeInsets.fromLTRB(4, 12, 12, 12),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppTheme.surfaceOf(context),
        borderRadius: BorderRadius.circular(2),
        border: Border.all(color: AppTheme.borderOf(context)),
      ),
      child: ListView(
        children: [
          const Text('笔刷', style: TextStyle(fontWeight: FontWeight.bold)),
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final style in BrushStyle.drawableBrushes)
                _ToolIconButton(
                  tooltip: style.label,
                  icon: _brushIcon(style),
                  selected: viewModel.brushStyle == style,
                  onTap: () => viewModel.selectBrush(style),
                ),
              _ToolIconButton(
                tooltip: '填充',
                icon: Icons.format_color_fill_rounded,
                selected: viewModel.brushStyle == BrushStyle.fill,
                onTap: () => viewModel.selectBrush(BrushStyle.fill),
              ),
              _ToolIconButton(
                tooltip: '橡皮（快捷键 E）',
                icon: Icons.cleaning_services_rounded,
                selected: viewModel.brushStyle == BrushStyle.eraser &&
                    !viewModel.eyedropperMode,
                onTap: () => viewModel.selectBrush(BrushStyle.eraser),
              ),
              _ToolIconButton(
                tooltip: '吸管取色（快捷键 I）',
                icon: Icons.colorize_rounded,
                selected: viewModel.eyedropperMode,
                onTap: viewModel.toggleEyedropper,
              ),
              _ToolIconButton(
                tooltip: '辅助线：${viewModel.guideMode.label}',
                icon: Icons.grid_on_rounded,
                selected: viewModel.guideMode != CanvasGuideMode.none,
                onTap: viewModel.cycleGuideMode,
              ),
            ],
          ),
          const SizedBox(height: 12),
          const Text('颜色', style: TextStyle(fontWeight: FontWeight.bold)),
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final color in palette)
                GestureDetector(
                  onTap: () => viewModel.selectColor(color),
                  child: Container(
                    width: 30,
                    height: 30,
                    decoration: BoxDecoration(
                      color: color,
                      shape: BoxShape.circle,
                      border: Border.all(
                        color: viewModel.brushColor == color
                            ? accent
                            : AppTheme.borderOf(context),
                        width: viewModel.brushColor == color ? 2.5 : 1,
                      ),
                    ),
                  ),
                ),
              Tooltip(
                message: '自由选色',
                child: GestureDetector(
                  onTap: () => _showColorPickerDialog(context),
                  child: Container(
                    width: 30,
                    height: 30,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      gradient: const SweepGradient(
                        colors: [
                          Colors.red,
                          Colors.yellow,
                          Colors.green,
                          Colors.cyan,
                          Colors.blue,
                          Colors.purple,
                          Colors.red,
                        ],
                      ),
                      border: Border.all(
                        color: !palette.contains(viewModel.brushColor)
                            ? accent
                            : AppTheme.borderOf(context),
                        width: 2,
                      ),
                    ),
                    child: const Icon(
                      Icons.color_lens_rounded,
                      size: 16,
                      color: Colors.white,
                    ),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              _CompactDotControl(
                tooltip: '笔刷粗细：${viewModel.brushWidth.round()}',
                dotSize: (viewModel.brushWidth * 0.65).clamp(6.0, 20.0),
                color: viewModel.brushColor,
                onOpen: () => _showWidthPopover(context),
              ),
              const SizedBox(width: 8),
              _CompactIconPopoverButton(
                tooltip: '平滑度：${(viewModel.smoothing * 100).round()}%',
                icon: Icons.gesture_rounded,
                label: '${(viewModel.smoothing * 100).round()}%',
                onOpen: () => _showSmoothingPopover(context),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              _ToolIconButton(
                tooltip: '移动画板（空格/右键拖拽/方向键）',
                icon: Icons.pan_tool_alt_rounded,
                selected: viewModel.panMode,
                onTap: viewModel.togglePanMode,
              ),
              _ToolIconButton(
                tooltip: '撤销',
                icon: Icons.undo_rounded,
                selected: false,
                onTap: viewModel.canUndo ? viewModel.undo : null,
              ),
              _ToolIconButton(
                tooltip: '重做',
                icon: Icons.redo_rounded,
                selected: false,
                onTap: viewModel.canRedo ? viewModel.redo : null,
              ),
              _ToolIconButton(
                tooltip: '清空画布',
                icon: Icons.delete_sweep_rounded,
                selected: false,
                onTap: viewModel.canUndo ? viewModel.clearCanvas : null,
              ),
            ],
          ),
          if (viewModel.mode == StudioMode.soloPractice) ...[
            const SizedBox(height: 10),
            FilledButton(
              onPressed: viewModel.nextPracticeWord,
              child: Text(viewModel.practiceCompleted ? '已完成' : '下一题'),
            ),
            const SizedBox(height: 6),
            OutlinedButton(
              onPressed: viewModel.openReview,
              child: const Text('查看复盘'),
            ),
          ],
          if (viewModel.mode == StudioMode.multiplayer) ...[
            const SizedBox(height: 14),
            const Text('实时记分榜', style: TextStyle(fontWeight: FontWeight.bold)),
            const SizedBox(height: 6),
            ..._buildScoreboardRows(context),
          ],
        ],
      ),
    );
  }

  List<Widget> _buildScoreboardRows(BuildContext context) {
    final sorted = List<PlayerInfo>.from(viewModel.matchState.players)
      ..sort((a, b) => b.score.compareTo(a.score));
    return [
      for (final p in sorted)
        Container(
          margin: const EdgeInsets.only(bottom: 6),
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.05),
            borderRadius: BorderRadius.circular(12),
          ),
          child: Row(
            children: [
              CircleAvatar(
                radius: 12,
                child: Text(
                  p.name.isNotEmpty ? p.name[0] : '?',
                  style: const TextStyle(fontSize: 11),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  p.name,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12),
                ),
              ),
              if (p.id == viewModel.matchState.drawerId &&
                  viewModel.matchState.phase == MatchPhase.drawing)
                const Padding(
                  padding: EdgeInsets.only(right: 4),
                  child: Text('🎨', style: TextStyle(fontSize: 12)),
                )
              else if (p.hasGuessed)
                const Padding(
                  padding: EdgeInsets.only(right: 4),
                  child: Icon(
                    Icons.check_circle_rounded,
                    size: 14,
                    color: AppTheme.accent,
                  ),
                ),
              Text(
                '${p.score}',
                style: const TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.bold,
                  color: AppTheme.accent,
                ),
              ),
              if (viewModel.isCloudMode &&
                  p.name != viewModel.settings.displayName) ...[
                const SizedBox(width: 2),
                InkWell(
                  onTap: () => viewModel.toggleMuteSender(p.name),
                  child: Tooltip(
                    message: viewModel.mutedSenders.contains(p.name)
                        ? '取消屏蔽发言'
                        : '屏蔽发言',
                    child: Icon(
                      viewModel.mutedSenders.contains(p.name)
                          ? Icons.volume_off_rounded
                          : Icons.volume_up_rounded,
                      size: 14,
                      color: viewModel.mutedSenders.contains(p.name)
                          ? Colors.orangeAccent
                          : AppTheme.textSecondaryOf(context),
                    ),
                  ),
                ),
                const SizedBox(width: 4),
                InkWell(
                  onTap: () => viewModel.voteKickPlayer(p.id),
                  child: Tooltip(
                    message: '投票踢出',
                    child: Icon(
                      Icons.person_remove_rounded,
                      size: 14,
                      color: AppTheme.textSecondaryOf(context),
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
    ];
  }

  Widget _buildRevealOverlay(BuildContext context) {
    return Positioned.fill(
      child: ColoredBox(
        color: Colors.black54,
        child: Center(
          child: Card(
            margin: const EdgeInsets.all(24),
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Text(
                    '本轮答案揭晓',
                    style: TextStyle(color: AppTheme.textSecondary),
                  ),
                  const SizedBox(height: 8),
                  Text(
                    viewModel.matchState.currentWord,
                    style: const TextStyle(
                      fontSize: 28,
                      fontWeight: FontWeight.bold,
                      color: AppTheme.accent,
                    ),
                  ),
                  const SizedBox(height: 12),
                  const Text(
                    '即将进入下一位画手…',
                    style: TextStyle(fontSize: 12, color: AppTheme.textSecondary),
                  ),
                  if (viewModel.isCloudMode &&
                      viewModel.matchState.currentWord.isNotEmpty) ...[
                    const SizedBox(height: 12),
                    TextButton.icon(
                      onPressed: () => _showSuggestWordDialog(
                        context,
                        viewModel.matchState.currentWord,
                      ),
                      icon: const Icon(Icons.edit_note_rounded, size: 16),
                      label: const Text('为本题补充别名 / 提示'),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  Future<void> _showSuggestWordDialog(BuildContext context, String word) async {
    final aliasCtrl = TextEditingController();
    final hintCtrl = TextEditingController();
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('为「$word」补充词条建议'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: aliasCtrl,
              decoration: const InputDecoration(labelText: '补充同义别名（可选）'),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: hintCtrl,
              decoration: const InputDecoration(labelText: '补充小猫提示（可选）'),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () async {
              final alias = aliasCtrl.text.trim();
              final hint = hintCtrl.text.trim();
              if (alias.isEmpty && hint.isEmpty) return;
              await viewModel.cloudService?.suggestWord(
                word: word,
                alias: alias,
                hint: hint,
              );
              if (ctx.mounted) Navigator.of(ctx).pop();
              if (context.mounted) {
                ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(content: Text('已提交词条建议，感谢共建！')),
                );
              }
            },
            child: const Text('提交'),
          ),
        ],
      ),
    );
    aliasCtrl.dispose();
    hintCtrl.dispose();
  }

  Widget _buildResultsOverlay(BuildContext context) {
    final sorted = List<PlayerInfo>.from(viewModel.matchState.players)
      ..sort((a, b) => b.score.compareTo(a.score));
    return Positioned.fill(
      child: ColoredBox(
        color: Colors.black54,
        child: Center(
          child: Card(
            margin: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Text(
                      '🏆 对局结算排行榜',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 20, fontWeight: FontWeight.bold),
                    ),
                    const SizedBox(height: 14),
                    for (var i = 0; i < sorted.length; i++)
                      ListTile(
                        dense: true,
                        leading: Text(
                          i == 0
                              ? '🥇'
                              : (i == 1 ? '🥈' : (i == 2 ? '🥉' : '${i + 1}.')),
                          style: const TextStyle(fontSize: 18),
                        ),
                        title: Text(sorted[i].name),
                        trailing: Text(
                          '${sorted[i].score} 分',
                          style: const TextStyle(
                            fontWeight: FontWeight.bold,
                            color: AppTheme.accent,
                          ),
                        ),
                      ),
                    const SizedBox(height: 16),
                    if (viewModel.isHost)
                      FilledButton.icon(
                        onPressed: viewModel.rematchMultiplayer,
                        icon: const Icon(Icons.replay_rounded),
                        label: const Text('再来一局'),
                      ),
                    const SizedBox(height: 8),
                    OutlinedButton(
                      onPressed: () => Navigator.of(context).pop(),
                      child: const Text('返回主菜单'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildChoosingOverlay(BuildContext context) {
    final choices = viewModel.wordChoices;
    return Positioned.fill(
      child: ColoredBox(
        color: Colors.black54,
        child: Center(
          child: Card(
            margin: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        const Text(
                          '选词环节',
                          style: TextStyle(
                            fontSize: 18,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                        Chip(label: Text('${viewModel.matchState.secondsLeft}s')),
                      ],
                    ),
                    const SizedBox(height: 12),
                    if (viewModel.isHost && choices.isNotEmpty) ...[
                      const Text(
                        '请选择本轮要画的词语：',
                        style: TextStyle(color: AppTheme.textSecondary),
                      ),
                      const SizedBox(height: 12),
                      for (final entry in choices) ...[
                        FilledButton.tonal(
                          onPressed: () => viewModel.selectWord(entry),
                          child: Text('${entry.word}（${entry.category}）'),
                        ),
                        const SizedBox(height: 8),
                      ],
                    ] else
                      const Padding(
                        padding: EdgeInsets.symmetric(vertical: 16),
                        child: Center(child: Text('画手正在选词，请稍候…')),
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildLobbyOverlay(BuildContext context) {
    final players = viewModel.matchState.players;
    final maxPlayers = viewModel.matchConfig.maxPlayers;
    final colorScheme = Theme.of(context).colorScheme;
    return Positioned.fill(
      child: ColoredBox(
        color: Colors.black54,
        child: Center(
          child: Card(
            margin: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        const Text(
                          '联机等待大厅',
                          style: TextStyle(
                            fontSize: 18,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                        Chip(
                          label: Text('在线 ${players.length}/$maxPlayers 人'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    if (viewModel.cloudRoomCode != null) ...[
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              '☁️ 房间编号：${viewModel.cloudRoomCode}',
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.bold,
                                color: colorScheme.primary,
                              ),
                            ),
                          ),
                          OutlinedButton.icon(
                            onPressed: () {
                              final code = viewModel.cloudRoomCode!;
                              final pwd = viewModel.cloudService?.currentRoomPassword ?? '';
                              final link = '${Uri.base.origin}/?room=$code';
                              final share = pwd.isNotEmpty
                                  ? '来《喵朵朵》一起画画！房间编号：$code，密码：$pwd，直达链接：$link'
                                  : '来《喵朵朵》一起画画！房间编号：$code，直达链接：$link';
                              Clipboard.setData(ClipboardData(text: share));
                              ScaffoldMessenger.of(context).showSnackBar(
                                const SnackBar(content: Text('已复制房间编号与邀请链接')),
                              );
                            },
                            icon: const Icon(Icons.share_rounded, size: 16),
                            label: const Text('分享房间'),
                          ),
                        ],
                      ),
                    ] else if (viewModel.isHost)
                      Text(
                        '房主 IPv4：${viewModel.hostAddresses.join(' / ')}:${viewModel.settings.customPort}',
                        style: TextStyle(
                          fontSize: 12,
                          color: colorScheme.primary,
                        ),
                      ),
                    const SizedBox(height: 12),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxHeight: 200),
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: players.length,
                        separatorBuilder: (_, _) => const SizedBox(height: 6),
                        itemBuilder: (_, index) {
                          final p = players[index];
                          return ListTile(
                            dense: true,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(14),
                            ),
                            tileColor: Colors.white.withValues(alpha: 0.05),
                            leading: CircleAvatar(
                              radius: 16,
                              child: Text(
                                p.name.isNotEmpty ? p.name[0] : '?',
                              ),
                            ),
                            title: Text(p.name),
                            trailing: p.isHost
                                ? const Chip(label: Text('房主'))
                                : null,
                          );
                        },
                      ),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      players.length < 2
                          ? '至少需要 2 名玩家才能开始对局，请等待好友加入…'
                          : '人数已满足（${players.length} 人），可以开始对局！',
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 12,
                        color: players.length < 2
                            ? AppTheme.textSecondary
                            : colorScheme.primary,
                      ),
                    ),
                    const SizedBox(height: 16),
                    if (viewModel.isHost)
                      FilledButton.icon(
                        onPressed: viewModel.canStartMatch
                            ? viewModel.startMultiplayerMatch
                            : null,
                        icon: const Icon(Icons.play_arrow_rounded),
                        label: const Text('开始对局'),
                      )
                    else
                      const Center(child: Text('等待房主开始对局…')),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildReviewOverlay(BuildContext context) {
    final records = viewModel.reviewRecords;
    if (records.isEmpty) return const SizedBox.shrink();
    final idx = viewModel.reviewIndex.clamp(0, records.length - 1);
    final record = records[idx];

    return ColoredBox(
      color: Colors.black54,
      child: Center(
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ReviewReplayDialog(
                key: ValueKey('${record.round}_${record.word}_$idx'),
                title: '复盘 · 第 ${record.round} 题 · ${record.word}',
                subtitle: '画手：${record.painter}（共 ${records.length} 题）',
                marks: record.marks,
              ),
              if (records.length > 1)
                Wrap(
                  spacing: 8,
                  children: [
                    for (var i = 0; i < records.length; i++)
                      ChoiceChip(
                        label: Text('第 ${i + 1} 题'),
                        selected: i == idx,
                        onSelected: (_) => viewModel.selectReviewIndex(i),
                      ),
                  ],
                ),
              const SizedBox(height: 6),
              FilledButton.tonal(
                onPressed: viewModel.closeReview,
                child: const Text('返回画室'),
              ),
            ],
          ),
        ),
      ),
    );
  }
  Future<void> _showColorPickerDialog(BuildContext context) async {
    var hsv = HSVColor.fromColor(viewModel.brushColor);
    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          final current = hsv.toColor();
          const wheelSize = 200.0;

          void handleWheel(Offset localPos) {
            const center = Offset(wheelSize / 2, wheelSize / 2);
            final delta = localPos - center;
            final dist = (delta.distance / (wheelSize / 2)).clamp(0.0, 1.0);
            var angle = (math.atan2(delta.dy, delta.dx) * 180 / math.pi);
            if (angle < 0) angle += 360;
            setDialogState(() {
              hsv = hsv.withHue(angle).withSaturation(dist);
            });
          }

          final rad = hsv.hue * math.pi / 180;
          final r = hsv.saturation * (wheelSize / 2);
          final thumb = Offset(
            wheelSize / 2 + math.cos(rad) * r,
            wheelSize / 2 + math.sin(rad) * r,
          );

          return AlertDialog(
            title: const Text('色轮选色'),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                GestureDetector(
                  onPanDown: (d) => handleWheel(d.localPosition),
                  onPanUpdate: (d) => handleWheel(d.localPosition),
                  child: SizedBox(
                    width: wheelSize,
                    height: wheelSize,
                    child: Stack(
                      children: [
                        CustomPaint(
                          size: const Size(wheelSize, wheelSize),
                          painter: _ColorWheelPainter(value: hsv.value),
                        ),
                        Positioned(
                          left: thumb.dx - 8,
                          top: thumb.dy - 8,
                          child: Container(
                            width: 16,
                            height: 16,
                            decoration: BoxDecoration(
                              color: current,
                              shape: BoxShape.circle,
                              border: Border.all(color: Colors.white, width: 2.5),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    Container(
                      width: 32,
                      height: 32,
                      decoration: BoxDecoration(
                        color: current,
                        shape: BoxShape.circle,
                        border: Border.all(color: Colors.white24, width: 2),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Slider(
                        value: hsv.value,
                        min: 0.05,
                        max: 1.0,
                        onChanged: (v) =>
                            setDialogState(() => hsv = hsv.withValue(v)),
                      ),
                    ),
                  ],
                ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () {
                  viewModel.selectColor(current);
                  Navigator.of(ctx).pop();
                },
                child: const Text('应用'),
              ),
            ],
          );
        },
      ),
    );
  }

  Future<void> _showWidthPopover(BuildContext context) async {
    await showDialog<void>(
      context: context,
      builder: (ctx) => ListenableBuilder(
        listenable: viewModel,
        builder: (ctx, _) => AlertDialog(
          title: Text('笔刷粗细：${viewModel.brushWidth.round()}'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Slider(
                value: viewModel.brushWidth,
                min: 2,
                max: 32,
                onChanged: viewModel.setBrushWidth,
              ),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  for (final preset in const [
                    ('S', 4.0),
                    ('M', 8.0),
                    ('L', 14.0),
                    ('XL', 22.0),
                  ])
                    OutlinedButton(
                      style: OutlinedButton.styleFrom(
                        minimumSize: const Size(44, 36),
                        padding: EdgeInsets.zero,
                      ),
                      onPressed: () => viewModel.setBrushWidth(preset.$2),
                      child: Text(preset.$1),
                    ),
                ],
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('完成'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _showSmoothingPopover(BuildContext context) async {
    await showDialog<void>(
      context: context,
      builder: (ctx) => ListenableBuilder(
        listenable: viewModel,
        builder: (ctx, _) => AlertDialog(
          title: Text('新笔画平滑度：${(viewModel.smoothing * 100).round()}%'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text(
                '仅作用于接下来绘制的新笔画，不会改变已有笔画。',
                style: TextStyle(fontSize: 12, color: AppTheme.textSecondary),
              ),
              const SizedBox(height: 8),
              Slider(
                value: viewModel.smoothing,
                min: 0.0,
                max: 1.0,
                onChanged: viewModel.setSmoothing,
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('完成'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _showStudioSettingsDialog(BuildContext context) async {
    final nameCtrl = TextEditingController(text: viewModel.settings.displayName);
    var reduceMotion = viewModel.settings.reduceMotion;
    var soundEnabled = viewModel.settings.soundEnabled;
    var stylusOnly = viewModel.settings.stylusOnly;
    var rounds = viewModel.matchConfig.rounds;
    var drawSeconds = viewModel.matchConfig.drawSeconds;
    var category = viewModel.matchConfig.category;
    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: const Text('对局设置'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: nameCtrl,
                  decoration: const InputDecoration(labelText: '昵称'),
                ),
                const SizedBox(height: 8),
                if (viewModel.mode == StudioMode.multiplayer ||
                    viewModel.mode == StudioMode.soloPractice) ...[
                  DropdownButtonFormField<String>(
                    initialValue: category,
                    decoration: const InputDecoration(labelText: '词库分类'),
                    items: [
                      for (final cat in WordBankRepository.categoryNames)
                        DropdownMenuItem(value: cat, child: Text(cat)),
                    ],
                    onChanged: (v) {
                      if (v != null) setDialogState(() => category = v);
                    },
                  ),
                  const SizedBox(height: 8),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Text('轮数：$rounds 轮'),
                      Slider(
                        value: rounds.toDouble(),
                        min: 1,
                        max: 5,
                        divisions: 4,
                        onChanged: (v) =>
                            setDialogState(() => rounds = v.round()),
                      ),
                    ],
                  ),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Text('时长：${drawSeconds}s'),
                      Slider(
                        value: drawSeconds.toDouble(),
                        min: 45,
                        max: 120,
                        divisions: 5,
                        onChanged: (v) =>
                            setDialogState(() => drawSeconds = v.round()),
                      ),
                    ],
                  ),
                ],
                SwitchListTile(
                  title: const Text('音效反馈'),
                  value: soundEnabled,
                  onChanged: (v) => setDialogState(() => soundEnabled = v),
                ),
                SwitchListTile(
                  title: const Text('仅限触控笔绘制'),
                  value: stylusOnly,
                  onChanged: (v) => setDialogState(() => stylusOnly = v),
                ),
                SwitchListTile(
                  title: const Text('减少动画'),
                  value: reduceMotion,
                  onChanged: (v) => setDialogState(() => reduceMotion = v),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () {
                final name = nameCtrl.text.trim().isNotEmpty
                    ? nameCtrl.text.trim()
                    : '小画家';
                viewModel.updateSettings(
                  viewModel.settings.copyWith(
                    displayName: name,
                    soundEnabled: soundEnabled,
                    stylusOnly: stylusOnly,
                    reduceMotion: reduceMotion,
                  ),
                );
                viewModel.updateMatchConfig(
                  viewModel.matchConfig.copyWith(
                    rounds: rounds,
                    drawSeconds: drawSeconds,
                    category: category,
                  ),
                );
                Navigator.of(ctx).pop();
              },
              child: const Text('保存'),
            ),
          ],
        ),
      ),
    );
    nameCtrl.dispose();
  }

  IconData _brushIcon(BrushStyle style) {
    return switch (style) {
      BrushStyle.round => Icons.brush_rounded,
      BrushStyle.pencil => Icons.edit_rounded,
      BrushStyle.marker => Icons.format_paint_rounded,
      BrushStyle.watercolor => Icons.water_drop_rounded,
      BrushStyle.spray => Icons.grain_rounded,
      BrushStyle.glow => Icons.auto_fix_high_rounded,
      BrushStyle.fineliner => Icons.draw_rounded,
      BrushStyle.eraser => Icons.cleaning_services_rounded,
      BrushStyle.fill => Icons.format_color_fill_rounded,
    };
  }
}

class _ToolIconButton extends StatelessWidget {
  const _ToolIconButton({
    required this.tooltip,
    required this.icon,
    required this.selected,
    required this.onTap,
  });

  final String tooltip;
  final IconData icon;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colorScheme = Theme.of(context).colorScheme;
    final enabled = onTap != null;
    return Tooltip(
      message: tooltip,
      child: Semantics(
        button: true,
        label: tooltip,
        selected: selected,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(2),
          child: AnimatedContainer(
            duration: const Duration(milliseconds: 180),
            curve: MoewMotion.silk,
            width: 44,
            height: 44,
            decoration: BoxDecoration(
              color: selected
                  ? colorScheme.primary.withValues(alpha: 0.22)
                  : Colors.white.withValues(alpha: enabled ? 0.06 : 0.02),
              borderRadius: BorderRadius.circular(2),
              border: Border.all(
                color: selected
                    ? colorScheme.primary
                    : Colors.white.withValues(alpha: 0.10),
                width: selected ? 1.5 : 1.0,
              ),
            ),
            child: Icon(
              icon,
              size: 20,
              color: !enabled
                  ? Colors.white.withValues(alpha: 0.25)
                  : selected
                      ? colorScheme.primary
                      : AppTheme.textPrimary,
            ),
          ),
        ),
      ),
    );
  }
}

class _CompactDotControl extends StatelessWidget {
  const _CompactDotControl({
    required this.tooltip,
    required this.dotSize,
    required this.color,
    required this.onOpen,
  });

  final String tooltip;
  final double dotSize;
  final Color color;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onOpen,
        onHover: (hovered) {
          if (hovered) {}
        },
        borderRadius: BorderRadius.circular(14),
        child: Container(
          width: 44,
          height: 44,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.06),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: Colors.white.withValues(alpha: 0.10)),
          ),
          child: Container(
            width: dotSize,
            height: dotSize,
            decoration: BoxDecoration(
              color: color,
              shape: BoxShape.circle,
            ),
          ),
        ),
      ),
    );
  }
}

class _CompactIconPopoverButton extends StatelessWidget {
  const _CompactIconPopoverButton({
    required this.tooltip,
    required this.icon,
    required this.label,
    required this.onOpen,
  });

  final String tooltip;
  final IconData icon;
  final String label;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onOpen,
        borderRadius: BorderRadius.circular(2),
        child: Container(
          height: 44,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: AppTheme.surfaceElevatedOf(context),
            borderRadius: BorderRadius.circular(2),
            border: Border.all(color: AppTheme.borderOf(context)),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 18, color: AppTheme.textPrimaryOf(context)),
              const SizedBox(width: 4),
              Text(
                label,
                style: TextStyle(
                  fontSize: 11,
                  color: AppTheme.textSecondaryOf(context),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ColorWheelPainter extends CustomPainter {
  const _ColorWheelPainter({required this.value});

  final double value;

  @override
  void paint(Canvas canvas, Size size) {
    final center = Offset(size.width / 2, size.height / 2);
    final radius = size.width / 2;

    final huePaint = Paint()
      ..shader = SweepGradient(
        colors: [
          HSVColor.fromAHSV(1, 0, 1, value).toColor(),
          HSVColor.fromAHSV(1, 60, 1, value).toColor(),
          HSVColor.fromAHSV(1, 120, 1, value).toColor(),
          HSVColor.fromAHSV(1, 180, 1, value).toColor(),
          HSVColor.fromAHSV(1, 240, 1, value).toColor(),
          HSVColor.fromAHSV(1, 300, 1, value).toColor(),
          HSVColor.fromAHSV(1, 360, 1, value).toColor(),
        ],
      ).createShader(Rect.fromCircle(center: center, radius: radius));
    canvas.drawCircle(center, radius, huePaint);

    final satPaint = Paint()
      ..shader = RadialGradient(
        colors: [
          HSVColor.fromAHSV(1, 0, 0, value).toColor(),
          Colors.transparent,
        ],
      ).createShader(Rect.fromCircle(center: center, radius: radius));
    canvas.drawCircle(center, radius, satPaint);
  }

  @override
  bool shouldRepaint(covariant _ColorWheelPainter oldDelegate) {
    return oldDelegate.value != value;
  }
}
