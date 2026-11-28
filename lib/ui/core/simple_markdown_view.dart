import 'package:flutter/material.dart';

import 'app_theme.dart';

/// 轻量级 Markdown 渲染组件，用于首页常驻公告等富文本展示。
class SimpleMarkdownView extends StatelessWidget {
  const SimpleMarkdownView({
    super.key,
    required this.data,
    this.compact = false,
  });

  final String data;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final lines = data.replaceAll('\r\n', '\n').split('\n');
    final textPrimary = AppTheme.textPrimaryOf(context);
    final textSecondary = AppTheme.textSecondaryOf(context);
    final accent = AppTheme.accentOf(context);
    final border = AppTheme.borderOf(context);

    final widgets = <Widget>[];
    for (final raw in lines) {
      final line = raw.trimRight();
      if (line.trim().isEmpty) {
        widgets.add(SizedBox(height: compact ? 4 : 6));
        continue;
      }
      if (line.startsWith('### ')) {
        widgets.add(_buildRichLine(
          line.substring(4),
          baseStyle: TextStyle(
            fontSize: compact ? 13 : 14,
            fontWeight: FontWeight.w700,
            color: textPrimary,
          ),
          accent: accent,
          codeBg: AppTheme.surfaceElevatedOf(context),
        ));
      } else if (line.startsWith('## ')) {
        widgets.add(_buildRichLine(
          line.substring(3),
          baseStyle: TextStyle(
            fontSize: compact ? 14 : 16,
            fontWeight: FontWeight.bold,
            color: textPrimary,
          ),
          accent: accent,
          codeBg: AppTheme.surfaceElevatedOf(context),
        ));
      } else if (line.startsWith('# ')) {
        widgets.add(_buildRichLine(
          line.substring(2),
          baseStyle: TextStyle(
            fontSize: compact ? 15 : 18,
            fontWeight: FontWeight.bold,
            color: textPrimary,
          ),
          accent: accent,
          codeBg: AppTheme.surfaceElevatedOf(context),
        ));
      } else if (line.startsWith('> ')) {
        widgets.add(Container(
          margin: const EdgeInsets.symmetric(vertical: 2),
          padding: const EdgeInsets.only(left: 8, top: 2, bottom: 2),
          decoration: BoxDecoration(
            border: Border(left: BorderSide(color: accent, width: 3)),
          ),
          child: _buildRichLine(
            line.substring(2),
            baseStyle: TextStyle(
              fontSize: compact ? 12 : 13,
              color: textSecondary,
              fontStyle: FontStyle.italic,
            ),
            accent: accent,
            codeBg: AppTheme.surfaceElevatedOf(context),
          ),
        ));
      } else if (line.startsWith('- ') || line.startsWith('* ')) {
        widgets.add(Padding(
          padding: const EdgeInsets.only(left: 4, top: 1, bottom: 1),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '• ',
                style: TextStyle(
                  fontSize: compact ? 12.5 : 13.5,
                  fontWeight: FontWeight.bold,
                  color: accent,
                ),
              ),
              Expanded(
                child: _buildRichLine(
                  line.substring(2),
                  baseStyle: TextStyle(
                    fontSize: compact ? 12.5 : 13.5,
                    color: textPrimary,
                  ),
                  accent: accent,
                  codeBg: AppTheme.surfaceElevatedOf(context),
                ),
              ),
            ],
          ),
        ));
      } else if (line.trim() == '---' || line.trim() == '***') {
        widgets.add(Divider(height: 10, color: border));
      } else {
        widgets.add(Padding(
          padding: const EdgeInsets.symmetric(vertical: 1),
          child: _buildRichLine(
            line,
            baseStyle: TextStyle(
              fontSize: compact ? 12.5 : 13.5,
              color: textPrimary,
            ),
            accent: accent,
            codeBg: AppTheme.surfaceElevatedOf(context),
          ),
        ));
      }
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: widgets,
    );
  }

  Widget _buildRichLine(
    String text, {
    required TextStyle baseStyle,
    required Color accent,
    required Color codeBg,
  }) {
    final spans = <InlineSpan>[];
    final pattern = RegExp(
      r'(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))',
    );
    var last = 0;
    for (final match in pattern.allMatches(text)) {
      if (match.start > last) {
        spans.add(TextSpan(text: text.substring(last, match.start)));
      }
      final token = match.group(0)!;
      if (token.startsWith('**') && token.endsWith('**')) {
        spans.add(TextSpan(
          text: token.substring(2, token.length - 2),
          style: const TextStyle(fontWeight: FontWeight.bold),
        ));
      } else if (token.startsWith('*') && token.endsWith('*')) {
        spans.add(TextSpan(
          text: token.substring(1, token.length - 1),
          style: const TextStyle(fontStyle: FontStyle.italic),
        ));
      } else if (token.startsWith('`') && token.endsWith('`')) {
        spans.add(TextSpan(
          text: ' ${token.substring(1, token.length - 1)} ',
          style: TextStyle(
            fontFamily: 'monospace',
            fontSize: (baseStyle.fontSize ?? 13) * 0.92,
            backgroundColor: codeBg,
            color: accent,
          ),
        ));
      } else if (token.startsWith('[')) {
        final closeBracket = token.indexOf('](');
        final label = token.substring(1, closeBracket);
        spans.add(TextSpan(
          text: label,
          style: TextStyle(
            color: accent,
            decoration: TextDecoration.underline,
          ),
        ));
      }
      last = match.end;
    }
    if (last < text.length) {
      spans.add(TextSpan(text: text.substring(last)));
    }
    return Text.rich(
      TextSpan(style: baseStyle, children: spans),
    );
  }
}
