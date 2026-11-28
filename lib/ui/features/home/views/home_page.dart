import 'dart:async';
import 'dart:math';
import 'dart:ui';

import 'package:flutter/material.dart';

import '../../../../data/repositories/brush_settings_repository.dart';
import '../../../../data/repositories/review_history_repository.dart';
import '../../../../data/repositories/word_bank_repository.dart';
import '../../../../data/services/cloud_match_service.dart';
import '../../../../data/services/ipv4_match_service.dart';
import '../../../../domain/models/match_state.dart';
import '../../../../domain/models/review_session.dart';
import '../../../core/app_theme.dart';
import '../../../core/simple_markdown_view.dart';
import '../../../core/web_keep_alive.dart';
import '../../admin/views/admin_page.dart';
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
      PageRouteBuilder<void>(
        transitionDuration: _settings.reduceMotion
            ? Duration.zero
            : const Duration(milliseconds: 320),
        reverseTransitionDuration: _settings.reduceMotion
            ? Duration.zero
            : const Duration(milliseconds: 240),
        pageBuilder: (_, _, _) => StudioPage(viewModel: vm),
        transitionsBuilder: (_, animation, _, child) {
          if (_settings.reduceMotion) return child;
          final curved = CurvedAnimation(
            parent: animation,
            curve: Curves.easeOutCubic,
          );
          return FadeTransition(
            opacity: curved,
            child: ScaleTransition(
              scale: Tween<double>(begin: 0.96, end: 1.0).animate(curved),
              child: child,
            ),
          );
        },
      ),
    );
  }

  Future<void> _showHistoryDialog() async {
    final sessions = await widget.historyRepo.listSessions();
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('复盘历史'),
        content: SizedBox(
          width: 400,
          height: 260,
          child: sessions.isEmpty
              ? const Center(child: Text('暂无本机复盘记录，完成练习或对局后会自动保存。'))
              : ListView.builder(
                  itemCount: sessions.length,
                  itemBuilder: (_, index) {
                    final s = sessions[index];
                    return ListTile(
                      title: Text(s.title),
                      subtitle: Text('共 ${s.records.length} 题'),
                      trailing: IconButton(
                        icon: const Icon(Icons.delete_outline),
                        onPressed: () async {
                          await widget.historyRepo.deleteSession(s.id);
                          if (ctx.mounted) Navigator.of(ctx).pop();
                          _showHistoryDialog();
                        },
                      ),
                      onTap: () {
                        Navigator.of(ctx).pop();
                        _openStudio(StudioMode.freeDraw, savedReview: s);
                      },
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
    final colorScheme = Theme.of(context).colorScheme;
    final textTheme = Theme.of(context).textTheme;

    return Scaffold(
      body: Stack(
        fit: StackFit.expand,
        children: [
          AnimatedSwitcher(
            duration: _settings.reduceMotion
                ? Duration.zero
                : const Duration(milliseconds: 900),
            child: Image.asset(
              artwork.assetPath,
              key: ValueKey(artwork.assetPath),
              fit: BoxFit.cover,
              width: double.infinity,
              height: double.infinity,
              errorBuilder: (_, _, _) =>
                  const ColoredBox(color: AppTheme.background),
            ),
          ),
          DecoratedBox(
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: [
                  Colors.black.withValues(alpha: 0.22),
                  Colors.black.withValues(alpha: 0.48),
                ],
              ),
            ),
          ),
          Center(
            child: ClipRRect(
              borderRadius: BorderRadius.circular(28),
              child: BackdropFilter(
                filter: ImageFilter.blur(sigmaX: 16, sigmaY: 16),
                child: Card(
                  color: colorScheme.surfaceContainerHigh.withValues(alpha: 0.82),
                  elevation: 8,
                  margin: const EdgeInsets.symmetric(horizontal: 20),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(28),
                    side: BorderSide(
                      color: colorScheme.outlineVariant.withValues(alpha: 0.45),
                    ),
                  ),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 440),
                    child: Padding(
                      padding: const EdgeInsets.all(28),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: [
                              Icon(
                                Icons.brush_rounded,
                                color: colorScheme.primary,
                                size: 28,
                              ),
                              const SizedBox(width: 10),
                              Text(
                                '喵朵朵 · MoewDoodle',
                                style: textTheme.headlineSmall?.copyWith(
                                  fontWeight: FontWeight.bold,
                                  color: colorScheme.onSurface,
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 6),
                          Text(
                            '多人你画我猜 · 矢量画板派对',
                            textAlign: TextAlign.center,
                            style: textTheme.bodySmall?.copyWith(
                              color: colorScheme.onSurfaceVariant,
                            ),
                          ),
                          const SizedBox(height: 24),
                          FilledButton.icon(
                            onPressed: _showHostDialog,
                            icon: const Icon(Icons.meeting_room_rounded),
                            label: Text(
                              widget.cloudService.isLoggedIn
                                  ? '开云端画室'
                                  : '登录并开画室',
                            ),
                          ),
                          const SizedBox(height: 12),
                          Row(
                            children: [
                              Expanded(
                                child: FilledButton.tonalIcon(
                                  onPressed: _showJoinDialog,
                                  icon: const Icon(Icons.group_add_rounded),
                                  label: const Text('加入好友'),
                                ),
                              ),
                              const SizedBox(width: 12),
                              Expanded(
                                child: FilledButton.tonalIcon(
                                  onPressed: () =>
                                      _openStudio(StudioMode.soloPractice),
                                  icon: const Icon(Icons.quiz_rounded),
                                  label: const Text('单人抽题练习'),
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 12),
                          Row(
                            children: [
                              Expanded(
                                child: OutlinedButton.icon(
                                  onPressed: () =>
                                      _openStudio(StudioMode.freeDraw),
                                  icon: const Icon(Icons.palette_outlined),
                                  label: const Text('自由试画'),
                                ),
                              ),
                              const SizedBox(width: 12),
                              Expanded(
                                child: OutlinedButton.icon(
                                  onPressed: _showHistoryDialog,
                                  icon: const Icon(Icons.history_rounded),
                                  label: const Text('复盘历史'),
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 10),
                          TextButton.icon(
                            onPressed: _showSettingsDialog,
                            icon: const Icon(Icons.settings_outlined, size: 18),
                            label: const Text('设置'),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
          Positioned(
            top: 18,
            right: 20,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                IconButton(
                  tooltip: '全站积分榜',
                  style: IconButton.styleFrom(
                    backgroundColor:
                        colorScheme.surfaceContainerHigh.withValues(alpha: 0.78),
                  ),
                  icon: const Icon(Icons.emoji_events_rounded, size: 18),
                  onPressed: _showLeaderboardDialog,
                ),
                const SizedBox(width: 8),
                IconButton(
                  tooltip: '切换明暗界面',
                  style: IconButton.styleFrom(
                    backgroundColor:
                        colorScheme.surfaceContainerHigh.withValues(alpha: 0.78),
                  ),
                  icon: Icon(
                    AppTheme.isDark(context)
                        ? Icons.light_mode_rounded
                        : Icons.dark_mode_rounded,
                    size: 18,
                  ),
                  onPressed: () async {
                    final nextDark = !AppTheme.isDark(context);
                    final next = _settings.copyWith(darkMode: nextDark);
                    AppTheme.darkModeNotifier.value = nextDark;
                    await widget.settingsRepo.save(next);
                    if (mounted) setState(() => _settings = next);
                  },
                ),
                const SizedBox(width: 8),
                if (widget.cloudService.currentUser?.isAdmin == true) ...[
                  ActionChip(
                    avatar: Icon(
                      Icons.admin_panel_settings_rounded,
                      size: 16,
                      color: colorScheme.primary,
                    ),
                    label: Text(
                      '管理后台',
                      style: textTheme.labelMedium?.copyWith(
                        color: colorScheme.onSurface,
                      ),
                    ),
                    backgroundColor:
                        colorScheme.surfaceContainerHigh.withValues(alpha: 0.78),
                    side: BorderSide(
                      color: colorScheme.outlineVariant.withValues(alpha: 0.4),
                    ),
                    onPressed: () {
                      Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder: (_) =>
                              AdminPage(cloudService: widget.cloudService),
                        ),
                      );
                    },
                  ),
                  const SizedBox(width: 8),
                ],
                ActionChip(
                  avatar: Icon(
                    widget.cloudService.isLoggedIn
                        ? Icons.verified_user_rounded
                        : Icons.person_outline_rounded,
                    size: 16,
                    color: colorScheme.primary,
                  ),
                  label: Text(
                    widget.cloudService.isLoggedIn
                        ? '${widget.cloudService.currentUser!.nickname}（切换）'
                        : '登录 / 注册',
                    style: textTheme.labelMedium?.copyWith(
                      color: colorScheme.onSurface,
                    ),
                  ),
                  backgroundColor:
                      colorScheme.surfaceContainerHigh.withValues(alpha: 0.78),
                  side: BorderSide(
                    color: colorScheme.outlineVariant.withValues(alpha: 0.4),
                  ),
                  onPressed: _showAuthDialog,
                ),
              ],
            ),
          ),
          if (_homeFeed.notice.isNotEmpty)
            Positioned(
              top: 18,
              left: 20,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: 420,
                  maxHeight: 220,
                ),
                child: Material(
                  color: colorScheme.surfaceContainerHigh.withValues(alpha: 0.88),
                  borderRadius: BorderRadius.circular(18),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(18),
                    onTap: _loadHomeFeed,
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
                      child: SingleChildScrollView(
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Padding(
                              padding: const EdgeInsets.only(top: 2),
                              child: Icon(
                                Icons.campaign_rounded,
                                size: 17,
                                color: colorScheme.primary,
                              ),
                            ),
                            const SizedBox(width: 8),
                            Flexible(
                              child: SimpleMarkdownView(
                                data: _homeFeed.notice,
                                compact: true,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          Positioned(
            right: 20,
            bottom: 18,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 520),
              child: Wrap(
                spacing: 8,
                runSpacing: 8,
                alignment: WrapAlignment.end,
                children: [
                  if (_homeFeed.showPublicRooms)
                    for (final r in _homeFeed.rooms.take(4))
                      ActionChip(
                        avatar: Icon(
                          r.hasPassword ? Icons.lock_rounded : Icons.meeting_room_rounded,
                          size: 15,
                          color: colorScheme.primary,
                        ),
                        label: Text(
                          '${r.code} · ${r.title} (${r.playerCount}/${r.maxPlayers})',
                        ),
                        backgroundColor:
                            colorScheme.surfaceContainerHigh.withValues(alpha: 0.82),
                        onPressed: () => _showJoinDialog(initialCode: r.code),
                      ),
                  if (_homeFeed.showFeaturedArt)
                    for (final art in _homeFeed.featuredArtworks.take(4))
                      ActionChip(
                        avatar: const Icon(
                          Icons.star_rounded,
                          size: 16,
                          color: Colors.amber,
                        ),
                        label: Text('精选：${art.word} · ${art.author}'),
                        backgroundColor:
                            colorScheme.surfaceContainerHigh.withValues(alpha: 0.82),
                        onPressed: () {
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
                ],
              ),
            ),
          ),
          Positioned(
            left: 20,
            bottom: 18,
            child: ActionChip(
              avatar: Icon(
                Icons.photo_library_outlined,
                size: 16,
                color: colorScheme.primary,
              ),
              label: Text(
                artwork.credit,
                style: textTheme.labelMedium?.copyWith(
                  color: colorScheme.onSurface,
                ),
              ),
              backgroundColor:
                  colorScheme.surfaceContainerHigh.withValues(alpha: 0.78),
              side: BorderSide(
                color: colorScheme.outlineVariant.withValues(alpha: 0.4),
              ),
              onPressed: () {
                setState(() {
                  _artworkIndex =
                      (_artworkIndex + 1) % AppTheme.artworks.length;
                });
              },
            ),
          ),
        ],
      ),
    );
  }
}
