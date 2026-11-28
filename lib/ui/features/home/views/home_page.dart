import 'dart:async';
import 'dart:math';

import 'package:flutter/material.dart';

import '../../../../data/repositories/brush_settings_repository.dart';
import '../../../../data/repositories/review_history_repository.dart';
import '../../../../data/repositories/word_bank_repository.dart';
import '../../../../data/services/cloud_match_service.dart';
import '../../../../data/services/ipv4_match_service.dart';
import '../../../../domain/models/match_state.dart';
import '../../../../domain/models/review_session.dart';
import '../../../core/app_theme.dart';
import '../../../core/moew_motion.dart';
import '../../../core/simple_markdown_view.dart';
import '../../../core/sound_fx.dart';
import '../../../core/web_keep_alive.dart';
import '../../admin/views/admin_page.dart';
import '../../history/views/review_history_page.dart';
import '../../studio/view_models/studio_view_model.dart';
import '../../studio/views/review_replay_dialog.dart';
import '../../studio/views/studio_page.dart';

class HomePage extends StatefulWidget {
  HomePage({
    super.key,
    required this.wordBank,
    required this.settingsRepo,
    required this.historyRepo,
    required this.matchService,
    CloudMatchService? cloudService,
  }) : cloudService = cloudService ?? CloudMatchService();

  final WordBankRepository wordBank;
  final BrushSettingsRepository settingsRepo;
  final ReviewHistoryRepository historyRepo;
  final Ipv4MatchService matchService;
  final CloudMatchService cloudService;

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  BrushSettingsData _settings = const BrushSettingsData();
  int _artworkIndex = 0;
  Timer? _artworkTimer;
  CloudHomeFeed _homeFeed = const CloudHomeFeed();

  @override
  void initState() {
    super.initState();
    _artworkIndex = Random().nextInt(AppTheme.artworks.length);
    _loadSettings();
    _loadHomeFeed();
    _artworkTimer = Timer.periodic(const Duration(seconds: 12), (_) {
      if (!mounted) return;
      setState(() {
        _artworkIndex = (_artworkIndex + 1) % AppTheme.artworks.length;
      });
    });
    final sharedRoom = Uri.base.queryParameters['room']?.trim();
    if (sharedRoom != null && sharedRoom.isNotEmpty) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _showJoinDialog(initialCode: sharedRoom);
      });
    }
  }

  Future<void> _loadHomeFeed() async {
    try {
      final needsSetup = await widget.cloudService.needsAdminSetup();
      final feed = await widget.cloudService.fetchHomeFeed();
      if (!mounted) return;
      setState(() => _homeFeed = feed);
      if (needsSetup && !widget.cloudService.isLoggedIn) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _showAdminSetupDialog();
        });
      }
    } catch (_) {}
  }

  Future<void> _showAdminSetupDialog() async {
    WebKeepAlive.ensureActive();
    final serverCtrl = TextEditingController(text: widget.cloudService.serverUrl);
    final userCtrl = TextEditingController();
    final passCtrl = TextEditingController();
    final nickCtrl = TextEditingController();
    String? errorText;

    await showDialog<void>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: const Text('首次启动 · 注册超级管理员'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Text(
                  '检测到当前云端数据库尚未建立管理员账户，请先创建超级管理员用于管理后台与服务配置。',
                  style: TextStyle(fontSize: 12, color: AppTheme.textSecondary),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: serverCtrl,
                  decoration: const InputDecoration(labelText: '云端服务器地址'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: userCtrl,
                  decoration: const InputDecoration(labelText: '管理员账号（至少 2 位）'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: passCtrl,
                  obscureText: true,
                  decoration: const InputDecoration(labelText: '管理员密码（至少 4 位）'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: nickCtrl,
                  decoration: const InputDecoration(labelText: '管理员昵称（可选留空）'),
                ),
                if (errorText != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    errorText!,
                    style: const TextStyle(color: Colors.redAccent, fontSize: 12),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('稍后设置'),
            ),
            FilledButton(
              onPressed: () async {
                widget.cloudService.serverUrl = serverCtrl.text.trim();
                try {
                  final admin = await widget.cloudService.setupAdmin(
                    username: userCtrl.text.trim(),
                    password: passCtrl.text,
                    nickname: nickCtrl.text.trim(),
                  );
                  final next = _settings.copyWith(
                    displayName: admin.nickname,
                    authToken: admin.token,
                  );
                  await widget.settingsRepo.save(next);
                  if (!mounted) return;
                  setState(() => _settings = next);
                  if (ctx.mounted) Navigator.of(ctx).pop();
                } catch (e) {
                  setDialogState(
                    () => errorText = '$e'.replaceFirst('Exception: ', ''),
                  );
                }
              },
              child: const Text('创建管理员并进入'),
            ),
          ],
        ),
      ),
    );
    serverCtrl.dispose();
    userCtrl.dispose();
    passCtrl.dispose();
    nickCtrl.dispose();
  }

  Future<void> _loadSettings() async {
    final loaded = await widget.settingsRepo.load();
    if (!mounted) return;
    if (loaded.authToken.isNotEmpty) {
      await widget.cloudService.restoreSession(loaded.authToken);
    }
    if (!mounted) return;
    setState(() => _settings = loaded);
  }

  @override
  void dispose() {
    _artworkTimer?.cancel();
    super.dispose();
  }

  Future<void> _openStudio(
    StudioMode mode, {
    String category = '全部',
    int count = 5,
    int seconds = 60,
    MatchConfig matchConfig = const MatchConfig(),
    ReviewSession? savedReview,
  }) async {
    final vm = StudioViewModel(
      wordBank: widget.wordBank,
      settingsRepo: widget.settingsRepo,
      historyRepo: widget.historyRepo,
      matchService: widget.matchService,
      cloudService: widget.cloudService,
      mode: mode,
      settings: _settings,
      practiceCategory: category,
      practiceCount: count,
      practiceSeconds: seconds,
      matchConfig: matchConfig,
      savedReview: savedReview,
    );
    await Navigator.of(context).push(
      MoewMotion.route<void>(
        StudioPage(viewModel: vm),
        reduceMotion: _settings.reduceMotion,
      ),
    );
  }

  Future<void> _openHistoryPage() async {
    SoundFx.click(enabled: _settings.soundEnabled);
    await Navigator.of(context).push(
      MoewMotion.route<void>(
        ReviewHistoryPage(
          historyRepo: widget.historyRepo,
          cloudService: widget.cloudService,
          soundEnabled: _settings.soundEnabled,
          onOpenSavedReview: (session) =>
              _openStudio(StudioMode.freeDraw, savedReview: session),
        ),
        reduceMotion: _settings.reduceMotion,
      ),
    );
  }

  Future<bool> _showAuthDialog() async {
    WebKeepAlive.ensureActive();
    var isRegister = false;
    final serverCtrl = TextEditingController(text: widget.cloudService.serverUrl);
    final userCtrl = TextEditingController();
    final passCtrl = TextEditingController();
    final nickCtrl = TextEditingController(); // 注册游戏昵称默认留空
    String? errorText;
    var success = false;

    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: Text(isRegister ? '注册云端账号' : '登录云端账号'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                SegmentedButton<bool>(
                  segments: const [
                    ButtonSegment(value: false, label: Text('登录')),
                    ButtonSegment(value: true, label: Text('注册')),
                  ],
                  selected: {isRegister},
                  onSelectionChanged: (s) =>
                      setDialogState(() => isRegister = s.first),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: serverCtrl,
                  decoration: const InputDecoration(labelText: '云端服务器地址'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: userCtrl,
                  decoration: const InputDecoration(labelText: '用户名（至少 2 位）'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: passCtrl,
                  obscureText: true,
                  decoration: const InputDecoration(labelText: '密码（至少 4 位）'),
                ),
                if (isRegister) ...[
                  const SizedBox(height: 10),
                  TextField(
                    controller: nickCtrl,
                    decoration: const InputDecoration(labelText: '游戏昵称'),
                  ),
                ],
                if (errorText != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    errorText!,
                    style: const TextStyle(color: Colors.redAccent, fontSize: 12),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () async {
                widget.cloudService.serverUrl = serverCtrl.text.trim();
                try {
                  final guest = await widget.cloudService.loginAsGuest(
                    nickname: nickCtrl.text.trim(),
                  );
                  final next = _settings.copyWith(
                    displayName: guest.nickname,
                    authToken: guest.token,
                  );
                  await widget.settingsRepo.save(next);
                  if (!mounted) return;
                  setState(() => _settings = next);
                  success = true;
                  if (ctx.mounted) Navigator.of(ctx).pop();
                } catch (e) {
                  setDialogState(
                    () => errorText = '$e'.replaceFirst('Exception: ', ''),
                  );
                }
              },
              child: const Text('游客免注册玩'),
            ),
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () async {
                widget.cloudService.serverUrl = serverCtrl.text.trim();
                try {
                  final user = isRegister
                      ? await widget.cloudService.register(
                          username: userCtrl.text.trim(),
                          password: passCtrl.text,
                          nickname: nickCtrl.text.trim(),
                        )
                      : await widget.cloudService.login(
                          username: userCtrl.text.trim(),
                          password: passCtrl.text,
                        );
                  final next = _settings.copyWith(
                    displayName: user.nickname,
                    authToken: user.token,
                  );
                  await widget.settingsRepo.save(next);
                  if (!mounted) return;
                  setState(() => _settings = next);
                  success = true;
                  if (ctx.mounted) Navigator.of(ctx).pop();
                } catch (e) {
                  setDialogState(() => errorText = '$e'.replaceFirst('Exception: ', ''));
                }
              },
              child: Text(isRegister ? '注册并登录' : '登录'),
            ),
          ],
        ),
      ),
    );
    serverCtrl.dispose();
    userCtrl.dispose();
    passCtrl.dispose();
    nickCtrl.dispose();
    return success;
  }

  Future<void> _showHostDialog() async {
    WebKeepAlive.ensureActive();
    if (!widget.cloudService.isLoggedIn) {
      final ok = await _showAuthDialog();
      if (!ok || !mounted) return;
    }
    final titleCtrl = TextEditingController(
      text: '${_settings.displayName} 的云端画室',
    );
    final roomPassCtrl = TextEditingController();
    String roomMode = 'classic';
    bool hostOnlyDraw = false;
    int maxPlayers = 8;
    String selectedCategory = '全部';
    int drawSeconds = 75;
    int rounds = 2;
    String? errorText;

    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: const Text('创建云端画室'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: titleCtrl,
                  decoration: InputDecoration(
                    labelText: '画室名称',
                    errorText: errorText,
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: roomPassCtrl,
                  obscureText: true,
                  decoration: const InputDecoration(
                    labelText: '房间密码（可选，留空为公开房间）',
                  ),
                ),
                const SizedBox(height: 12),
                SegmentedButton<String>(
                  segments: const [
                    ButtonSegment(value: 'classic', label: Text('经典画猜')),
                    ButtonSegment(value: 'tea', label: Text('茶绘共画')),
                  ],
                  selected: {roomMode},
                  onSelectionChanged: (s) =>
                      setDialogState(() => roomMode = s.first),
                ),
                const SizedBox(height: 12),
                DropdownButtonFormField<String>(
                  initialValue: selectedCategory,
                  decoration: const InputDecoration(labelText: '词库分类'),
                  items: [
                    for (final cat in WordBankRepository.categoryNames)
                      DropdownMenuItem(value: cat, child: Text(cat)),
                  ],
                  onChanged: (v) {
                    if (v != null) setDialogState(() => selectedCategory = v);
                  },
                ),
                const SizedBox(height: 10),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Text('玩家上限：$maxPlayers 人'),
                    Slider(
                      value: maxPlayers.toDouble(),
                      min: 2,
                      max: 8,
                      divisions: 6,
                      onChanged: (v) =>
                          setDialogState(() => maxPlayers = v.round()),
                    ),
                  ],
                ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Text('作画时长：${drawSeconds}s'),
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
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Text('对局轮数：$rounds 轮'),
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
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('仅房主可画（直播 / 教学模式）'),
                  value: hostOnlyDraw,
                  onChanged: (v) => setDialogState(() => hostOnlyDraw = v),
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
              onPressed: () async {
                try {
                  await widget.cloudService.createAndJoinRoom(
                    title: titleCtrl.text.trim(),
                    roomMode: roomMode,
                    hostOnlyDraw: hostOnlyDraw,
                    password: roomPassCtrl.text.trim(),
                    maxPlayers: maxPlayers,
                    rounds: rounds,
                    drawSeconds: drawSeconds,
                    category: selectedCategory,
                  );
                  if (!ctx.mounted) return;
                  Navigator.of(ctx).pop();
                  await _openStudio(
                    StudioMode.multiplayer,
                    matchConfig: MatchConfig(
                      maxPlayers: maxPlayers,
                      category: selectedCategory,
                      drawSeconds: drawSeconds,
                      rounds: rounds,
                    ),
                  );
                  await widget.cloudService.disconnect();
                  _loadHomeFeed();
                } catch (e) {
                  setDialogState(() => errorText = '创建失败：$e');
                }
              },
              child: const Text('创建云端画室'),
            ),
          ],
        ),
      ),
    );
    titleCtrl.dispose();
    roomPassCtrl.dispose();
  }

  Future<void> _showJoinDialog({String initialCode = ''}) async {
    WebKeepAlive.ensureActive();
    if (!widget.cloudService.isLoggedIn) {
      final ok = await _showAuthDialog();
      if (!ok || !mounted) return;
    }
    final codeCtrl = TextEditingController(text: initialCode);
    final passCtrl = TextEditingController();
    List<CloudRoomSummary> rooms = [];
    String? errorText;
    try {
      rooms = await widget.cloudService.listRooms();
    } catch (_) {}
    if (!mounted) return;

    Future<void> joinWithCode(
      BuildContext ctx,
      void Function(void Function()) setDialogState,
      String code,
      String pwd,
    ) async {
      try {
        final room =
            await widget.cloudService.verifyRoomPassword(code, password: pwd);
        await widget.cloudService.connectRoom(code, password: pwd);
        if (!ctx.mounted) return;
        Navigator.of(ctx).pop();
        await _openStudio(
          StudioMode.multiplayer,
          matchConfig: MatchConfig(
            maxPlayers: room.maxPlayers,
            rounds: room.rounds,
            drawSeconds: room.drawSeconds,
            category: room.category,
          ),
        );
        await widget.cloudService.disconnect();
        _loadHomeFeed();
      } catch (e) {
        setDialogState(
          () => errorText = '$e'.replaceFirst('Exception: ', ''),
        );
      }
    }

    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: const Text('加入云端画室'),
          content: SizedBox(
            width: 390,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: codeCtrl,
                  keyboardType: TextInputType.number,
                  decoration: InputDecoration(
                    labelText: '输入 6 位房间编号',
                    hintText: '如 839201',
                    errorText: errorText,
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: passCtrl,
                  obscureText: true,
                  decoration: const InputDecoration(
                    labelText: '房间密码（公开房间留空）',
                  ),
                ),
                const SizedBox(height: 12),
                if (rooms.isEmpty)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 12),
                    child: Text(
                      '当前暂无公开房间，可输入房间号或自己创建一个～',
                      style: TextStyle(fontSize: 12, color: AppTheme.textSecondary),
                    ),
                  )
                else
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 180),
                    child: ListView.builder(
                      shrinkWrap: true,
                      itemCount: rooms.length,
                      itemBuilder: (_, i) {
                        final r = rooms[i];
                        return ListTile(
                          dense: true,
                          leading: Icon(
                            r.hasPassword ? Icons.lock_rounded : Icons.public_rounded,
                            size: 18,
                          ),
                          title: Text('${r.title}（${r.code}）'),
                          subtitle: Text(
                            '${r.playerCount}/${r.maxPlayers} 人 · ${r.category}',
                          ),
                          trailing: FilledButton.tonal(
                            onPressed: () {
                              codeCtrl.text = r.code;
                              if (r.hasPassword && passCtrl.text.trim().isEmpty) {
                                setDialogState(
                                  () => errorText = '该房间已加密，请在上方输入房间密码后再点加入',
                                );
                                return;
                              }
                              joinWithCode(ctx, setDialogState, r.code, passCtrl.text.trim());
                            },
                            child: const Text('加入'),
                          ),
                        );
                      },
                    ),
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
                final code = codeCtrl.text.trim();
                if (code.length < 4) {
                  setDialogState(() => errorText = '请输入有效房间编号');
                  return;
                }
                joinWithCode(ctx, setDialogState, code, passCtrl.text.trim());
              },
              child: const Text('编号加入'),
            ),
          ],
        ),
      ),
    );
    codeCtrl.dispose();
    passCtrl.dispose();
  }

  Future<void> _showLeaderboardDialog() async {
    final rows = await widget.cloudService.fetchLeaderboard();
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('🏆 全站积分与小红花榜'),
        content: SizedBox(
          width: 420,
          height: 360,
          child: rows.isEmpty
              ? const Center(child: Text('暂无排行数据，快去开一局吧～'))
              : ListView.separated(
                  itemCount: rows.length,
                  separatorBuilder: (_, _) => const Divider(height: 1),
                  itemBuilder: (_, i) {
                    final r = rows[i];
                    return ListTile(
                      leading: CircleAvatar(
                        child: Text('${i + 1}'),
                      ),
                      title: Text('${r['nickname'] ?? r['username']}'),
                      subtitle: Text('@${r['username']}'),
                      trailing: Text(
                        '${r['totalScore'] ?? 0} 分 · 🌸 ${r['flowersReceived'] ?? 0}',
                        style: const TextStyle(fontWeight: FontWeight.bold),
                      ),
                    );
                  },
                ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('关闭'),
          ),
        ],
      ),
    );
  }

  Future<void> _showSettingsDialog() async {
    final nameCtrl = TextEditingController(text: _settings.displayName);
    final portCtrl = TextEditingController(text: _settings.customPort.toString());
    var reduceMotion = _settings.reduceMotion;
    var soundEnabled = _settings.soundEnabled;
    var stylusOnly = _settings.stylusOnly;
    var darkMode = _settings.darkMode;

    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: const Text('设置'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: nameCtrl,
                  decoration: const InputDecoration(labelText: '昵称'),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: portCtrl,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(labelText: '自定义联机端口 (1024–65535)'),
                ),
                const SizedBox(height: 8),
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
                SwitchListTile(
                  title: const Text('深色模式'),
                  value: darkMode,
                  onChanged: (v) => setDialogState(() => darkMode = v),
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
              onPressed: () async {
                final port = (int.tryParse(portCtrl.text.trim()) ?? 7777).clamp(1024, 65535);
                final name = nameCtrl.text.trim().isNotEmpty ? nameCtrl.text.trim() : '小画家';
                final next = _settings.copyWith(
                  displayName: name,
                  customPort: port,
                  soundEnabled: soundEnabled,
                  stylusOnly: stylusOnly,
                  reduceMotion: reduceMotion,
                  darkMode: darkMode,
                );
                await widget.settingsRepo.save(next);
                AppTheme.darkModeNotifier.value = darkMode;
                if (!mounted) return;
                setState(() => _settings = next);
                if (ctx.mounted) Navigator.of(ctx).pop();
              },
              child: const Text('保存'),
            ),
          ],
        ),
      ),
    );
    nameCtrl.dispose();
    portCtrl.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final artwork = AppTheme.artworks[_artworkIndex];
    final bg = AppTheme.backgroundOf(context);
    final surface = AppTheme.surfaceOf(context);
    final surfaceElevated = AppTheme.surfaceElevatedOf(context);
    final border = AppTheme.borderOf(context);
    final accent = AppTheme.accentOf(context);
    final textPrimary = AppTheme.textPrimaryOf(context);
    final textSecondary = AppTheme.textSecondaryOf(context);

    Widget bentoBox({
      required String tag,
      required Widget child,
      EdgeInsetsGeometry padding = const EdgeInsets.all(16),
    }) {
      return Container(
        decoration: BoxDecoration(
          color: surface,
          border: Border.all(color: border),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
              decoration: BoxDecoration(
                color: surfaceElevated,
                border: Border(bottom: BorderSide(color: border)),
              ),
              child: Row(
                children: [
                  Container(width: 6, height: 6, color: accent),
                  const SizedBox(width: 8),
                  Text(
                    tag,
                    style: TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 10,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 1.1,
                      color: textSecondary,
                    ),
                  ),
                ],
              ),
            ),
            Padding(padding: padding, child: child),
          ],
        ),
      );
    }

    final controlPanel = bentoBox(
      tag: 'CONTROL // 核心控制台',
      padding: const EdgeInsets.all(20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Container(
                width: 36,
                height: 36,
                decoration: BoxDecoration(
                  color: accent.withValues(alpha: 0.14),
                  border: Border.all(color: accent),
                ),
                child: Icon(Icons.brush_rounded, color: accent, size: 20),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '喵朵朵 · MOEWDOODLE',
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w800,
                        letterSpacing: 0.5,
                        color: textPrimary,
                      ),
                    ),
                    Text(
                      '4:3 矢量画板 // 多人你画我猜派对',
                      style: TextStyle(fontSize: 12, color: textSecondary),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 18),
          FilledButton.icon(
            onPressed: () {
              SoundFx.click(enabled: _settings.soundEnabled);
              _showHostDialog();
            },
            icon: const Icon(Icons.meeting_room_rounded),
            label: Text(
              widget.cloudService.isLoggedIn ? '开云端画室' : '登录 / 游客开画室',
            ),
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                child: FilledButton.tonalIcon(
                  onPressed: () {
                    SoundFx.click(enabled: _settings.soundEnabled);
                    _showJoinDialog();
                  },
                  icon: const Icon(Icons.group_add_rounded),
                  label: const Text('加入好友'),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: FilledButton.tonalIcon(
                  onPressed: () {
                    SoundFx.click(enabled: _settings.soundEnabled);
                    _openStudio(StudioMode.soloPractice);
                  },
                  icon: const Icon(Icons.quiz_rounded),
                  label: const Text('单人抽题练习'),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: () {
                    SoundFx.click(enabled: _settings.soundEnabled);
                    _openStudio(StudioMode.freeDraw);
                  },
                  icon: const Icon(Icons.palette_outlined),
                  label: const Text('自由试画'),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _openHistoryPage,
                  icon: const Icon(Icons.history_rounded),
                  label: const Text('复盘历史'),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          OutlinedButton.icon(
            onPressed: () {
              SoundFx.click(enabled: _settings.soundEnabled);
              _showSettingsDialog();
            },
            icon: const Icon(Icons.settings_outlined, size: 18),
            label: const Text('系统与画笔设置'),
          ),
        ],
      ),
    );

    final galleryPanel = bentoBox(
      tag: 'GALLERY // 灵感名画',
      padding: EdgeInsets.zero,
      child: InkWell(
        onTap: () {
          SoundFx.click(enabled: _settings.soundEnabled);
          setState(() {
            _artworkIndex = (_artworkIndex + 1) % AppTheme.artworks.length;
          });
        },
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SizedBox(
              height: 165,
              child: AnimatedSwitcher(
                duration: MoewMotion.resolve(
                  const Duration(milliseconds: 500),
                  reduceMotion: _settings.reduceMotion,
                ),
                child: Image.asset(
                  artwork.assetPath,
                  key: ValueKey(artwork.assetPath),
                  fit: BoxFit.cover,
                  width: double.infinity,
                  height: 165,
                  errorBuilder: (_, _, _) => ColoredBox(color: surfaceElevated),
                ),
              ),
            ),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                border: Border(top: BorderSide(color: border)),
              ),
              child: Row(
                children: [
                  Icon(Icons.photo_library_outlined, size: 15, color: accent),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      artwork.credit,
                      style: TextStyle(fontSize: 12, color: textPrimary),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  Text(
                    '切换',
                    style: TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 11,
                      color: accent,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );

    final roomsPanel = bentoBox(
      tag: 'ROOMS & FEATURED // 在线画室与精选',
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_homeFeed.showPublicRooms && _homeFeed.rooms.isNotEmpty) ...[
            SizedBox(
              height: 112,
              child: ListView.builder(
                itemCount: _homeFeed.rooms.length,
                itemBuilder: (_, i) {
                  final r = _homeFeed.rooms[i];
                  return Container(
                    margin: const EdgeInsets.only(bottom: 6),
                    decoration: BoxDecoration(
                      color: surfaceElevated,
                      border: Border.all(color: border),
                    ),
                    child: ListTile(
                      dense: true,
                      leading: Icon(
                        r.hasPassword
                            ? Icons.lock_rounded
                            : Icons.meeting_room_rounded,
                        size: 16,
                        color: accent,
                      ),
                      title: Text(
                        '${r.code} · ${r.title}',
                        style: TextStyle(fontSize: 13, color: textPrimary),
                      ),
                      subtitle: Text(
                        '${r.playerCount}/${r.maxPlayers} 人 · ${r.category}',
                        style: TextStyle(fontSize: 11, color: textSecondary),
                      ),
                      trailing: Text(
                        'JOIN',
                        style: TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 11,
                          fontWeight: FontWeight.bold,
                          color: accent,
                        ),
                      ),
                      onTap: () {
                        SoundFx.click(enabled: _settings.soundEnabled);
                        _showJoinDialog(initialCode: r.code);
                      },
                    ),
                  );
                },
              ),
            ),
          ] else
            Text(
              '当前暂无公开房间，点击左侧「开云端画室」立即创建。',
              style: TextStyle(fontSize: 12, color: textSecondary),
            ),
          if (_homeFeed.showFeaturedArt &&
              _homeFeed.featuredArtworks.isNotEmpty) ...[
            const SizedBox(height: 10),
            SizedBox(
              height: 36,
              child: ListView.builder(
                scrollDirection: Axis.horizontal,
                itemCount: _homeFeed.featuredArtworks.length,
                itemBuilder: (_, i) {
                  final art = _homeFeed.featuredArtworks[i];
                  return Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: ActionChip(
                      avatar: const Icon(
                        Icons.star_rounded,
                        size: 15,
                        color: Colors.amber,
                      ),
                      label: Text('${art.word} · ${art.author}'),
                      onPressed: () {
                        SoundFx.click(enabled: _settings.soundEnabled);
                        WebKeepAlive.ensureActive();
                        final marks =
                            ReviewReplayDialog.decodeMarks(art.strokesJson);
                        showDialog<void>(
                          context: context,
                          builder: (_) => ReviewReplayDialog(
                            title: '精选画作回放 · ${art.word}',
                            subtitle: '作者：${art.author}',
                            marks: marks,
                          ),
                        );
                      },
                    ),
                  );
                },
              ),
            ),
          ],
        ],
      ),
    );

    return Scaffold(
      backgroundColor: bg,
      body: SafeArea(
        child: Column(
          children: [
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
              decoration: BoxDecoration(
                color: surface,
                border: Border(bottom: BorderSide(color: border)),
              ),
              child: Row(
                children: [
                  Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: accent,
                    ),
                    child: const Text(
                      'RAINCAT.SYS',
                      style: TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 11,
                        fontWeight: FontWeight.w800,
                        color: Colors.white,
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Text(
                    'ONLINE // 127.0.0.1:8080',
                    style: TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 11,
                      color: textSecondary,
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    tooltip: '全站积分榜',
                    icon: const Icon(Icons.emoji_events_rounded, size: 19),
                    onPressed: () {
                      SoundFx.click(enabled: _settings.soundEnabled);
                      _showLeaderboardDialog();
                    },
                  ),
                  IconButton(
                    tooltip: '切换明暗界面',
                    icon: Icon(
                      AppTheme.isDark(context)
                          ? Icons.light_mode_rounded
                          : Icons.dark_mode_rounded,
                      size: 19,
                    ),
                    onPressed: () async {
                      SoundFx.click(enabled: _settings.soundEnabled);
                      final nextDark = !AppTheme.isDark(context);
                      final next = _settings.copyWith(darkMode: nextDark);
                      AppTheme.darkModeNotifier.value = nextDark;
                      await widget.settingsRepo.save(next);
                      if (mounted) setState(() => _settings = next);
                    },
                  ),
                  if (widget.cloudService.currentUser?.isAdmin == true) ...[
                    const SizedBox(width: 6),
                    OutlinedButton.icon(
                      onPressed: () {
                        SoundFx.click(enabled: _settings.soundEnabled);
                        Navigator.of(context).push(
                          MoewMotion.route<void>(
                            AdminPage(cloudService: widget.cloudService),
                            reduceMotion: _settings.reduceMotion,
                          ),
                        );
                      },
                      icon: Icon(
                        Icons.admin_panel_settings_rounded,
                        size: 16,
                        color: accent,
                      ),
                      label: const Text('管理后台'),
                    ),
                  ],
                  const SizedBox(width: 8),
                  FilledButton.tonalIcon(
                    onPressed: () {
                      SoundFx.click(enabled: _settings.soundEnabled);
                      _showAuthDialog();
                    },
                    icon: Icon(
                      widget.cloudService.isLoggedIn
                          ? Icons.verified_user_rounded
                          : Icons.person_outline_rounded,
                      size: 16,
                    ),
                    label: Text(
                      widget.cloudService.isLoggedIn
                          ? widget.cloudService.currentUser!.nickname
                          : '登录 / 游客',
                    ),
                  ),
                ],
              ),
            ),
            Expanded(
              child: LayoutBuilder(
                builder: (context, constraints) {
                  final wide = constraints.maxWidth >= 900;
                  return SingleChildScrollView(
                    padding: const EdgeInsets.all(16),
                    child: Center(
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 1180),
                        child: wide
                            ? Row(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Expanded(flex: 5, child: controlPanel),
                                  const SizedBox(width: 16),
                                  Expanded(
                                    flex: 6,
                                    child: Column(
                                      children: [
                                        galleryPanel,
                                        if (_homeFeed.notice.isNotEmpty) ...[
                                          const SizedBox(height: 16),
                                          bentoBox(
                                            tag: 'NOTICE // 系统公告',
                                            child: SimpleMarkdownView(
                                              data: _homeFeed.notice,
                                              compact: true,
                                            ),
                                          ),
                                        ],
                                        const SizedBox(height: 16),
                                        roomsPanel,
                                      ],
                                    ),
                                  ),
                                ],
                              )
                            : Column(
                                children: [
                                  controlPanel,
                                  if (_homeFeed.notice.isNotEmpty) ...[
                                    const SizedBox(height: 14),
                                    bentoBox(
                                      tag: 'NOTICE // 系统公告',
                                      child: SimpleMarkdownView(
                                        data: _homeFeed.notice,
                                        compact: true,
                                      ),
                                    ),
                                  ],
                                  const SizedBox(height: 14),
                                  galleryPanel,
                                  const SizedBox(height: 14),
                                  roomsPanel,
                                ],
                              ),
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
