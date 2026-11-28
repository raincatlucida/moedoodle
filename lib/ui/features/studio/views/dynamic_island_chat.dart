import 'package:flutter/material.dart';

import '../../../core/app_theme.dart';
import '../../../core/moew_motion.dart';
import '../view_models/studio_view_model.dart';

class DynamicIslandChat extends StatefulWidget {
  const DynamicIslandChat({
    super.key,
    required this.viewModel,
    required this.reduceMotion,
  });

  final StudioViewModel viewModel;
  final bool reduceMotion;

  @override
  State<DynamicIslandChat> createState() => _DynamicIslandChatState();
}

class _DynamicIslandChatState extends State<DynamicIslandChat> {
  final TextEditingController _controller = TextEditingController();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _submit() {
    final text = _controller.text.trim();
    if (text.isEmpty) return;
    _controller.clear();
    widget.viewModel.sendChat(text);
  }

  @override
  Widget build(BuildContext context) {
    final vm = widget.viewModel;
    final duration = MoewMotion.resolve(
      const Duration(milliseconds: 280),
      reduceMotion: widget.reduceMotion,
    );

    if (!vm.chatOpen) {
      final hasToast = vm.islandToast != null && vm.islandToast!.isNotEmpty;
      return Align(
        alignment: Alignment.topCenter,
        child: Padding(
          padding: const EdgeInsets.only(top: 10),
          child: GestureDetector(
            onTap: () => vm.toggleChat(true),
            child: AnimatedContainer(
              duration: duration,
              curve: MoewMotion.spring,
              constraints: BoxConstraints(
                minWidth: 132,
                maxWidth: hasToast ? 360 : 160,
              ),
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              decoration: BoxDecoration(
                color: AppTheme.surfaceOf(context).withValues(alpha: 0.94),
                borderRadius: BorderRadius.circular(20),
                border: Border.all(
                  color: AppTheme.accentOf(context).withValues(alpha: 0.65),
                ),
                boxShadow: const [
                  BoxShadow(
                    color: Colors.black26,
                    blurRadius: 12,
                    offset: Offset(0, 4),
                  ),
                ],
              ),
              child: Text(
                hasToast ? vm.islandToast! : '💬 聊天',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: AppTheme.textPrimaryOf(context),
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
        ),
      );
    }

    return Align(
      alignment: Alignment.topCenter,
      child: Padding(
        padding: const EdgeInsets.only(top: 12),
        child: AnimatedContainer(
          duration: duration,
          width: 400,
          height: 310,
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: AppTheme.surfaceOf(context).withValues(alpha: 0.96),
            borderRadius: BorderRadius.circular(16),
            border: Border.all(
              color: AppTheme.accentOf(context).withValues(alpha: 0.55),
            ),
            boxShadow: const [
              BoxShadow(
                color: Colors.black26,
                blurRadius: 18,
                offset: Offset(0, 8),
              ),
            ],
          ),
          child: Column(
            children: [
              Row(
                children: [
                  Text(
                    '💬 聊天与动态',
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.bold,
                      color: AppTheme.textPrimaryOf(context),
                    ),
                  ),
                  const Spacer(),
                  TextButton(
                    onPressed: () => vm.toggleChat(false),
                    child: const Text('收起'),
                  ),
                ],
              ),
              Divider(height: 8, color: AppTheme.borderOf(context)),
              Expanded(
                child: vm.chatMessages.isEmpty
                    ? Center(
                        child: Text(
                          '还没有消息，发一句话打个招呼吧～',
                          style: TextStyle(
                            color: AppTheme.textSecondaryOf(context),
                          ),
                        ),
                      )
                    : ListView.builder(
                        itemCount: vm.chatMessages.length,
                        itemBuilder: (context, index) {
                          final msg = vm.chatMessages[index];
                          return Padding(
                            padding: const EdgeInsets.symmetric(vertical: 3),
                            child: Text(
                              msg.isSystem
                                  ? msg.text
                                  : '${msg.sender}：${msg.text}',
                              style: TextStyle(
                                fontSize: 13,
                                color: msg.isSystem
                                    ? AppTheme.accentOf(context)
                                    : AppTheme.textPrimaryOf(context),
                              ),
                            ),
                          );
                        },
                      ),
              ),
              const SizedBox(height: 8),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _controller,
                      onSubmitted: (_) => _submit(),
                      decoration: InputDecoration(
                        hintText: '说点什么吧…',
                        isDense: true,
                        filled: true,
                        fillColor: AppTheme.surfaceElevatedOf(context),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(10),
                          borderSide: BorderSide.none,
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: _submit,
                    child: const Text('发送'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
