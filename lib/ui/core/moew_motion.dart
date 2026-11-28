import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';

/// 独立物理曲线：基于阻尼弹簧模拟，不依赖 MD3 或 Miuix 预设曲线。
class MoewSpringCurve extends Curve {
  MoewSpringCurve({
    double mass = 1.0,
    double stiffness = 360.0,
    double damping = 26.0,
  }) : _sim = SpringSimulation(
          SpringDescription(mass: mass, stiffness: stiffness, damping: damping),
          0.0,
          1.0,
          0.0,
        );

  final SpringSimulation _sim;

  @override
  double transformInternal(double t) => _sim.x(t * 0.65);
}

/// 喵朵朵独立流畅动效系统。
class MoewMotion {
  const MoewMotion._();

  static final Curve spring = MoewSpringCurve();
  static const Curve silk = Cubic(0.22, 1.0, 0.36, 1.0);
  static const Duration fast = Duration(milliseconds: 180);
  static const Duration medium = Duration(milliseconds: 300);
  static const Duration slow = Duration(milliseconds: 420);

  static Duration resolve(Duration base, {required bool reduceMotion}) =>
      reduceMotion ? Duration.zero : base;

  /// 独立页面转场路由（轻盈缩放 + 微幅上浮 + 丝滑渐显）。
  static Route<T> route<T>(
    Widget page, {
    bool reduceMotion = false,
  }) {
    return PageRouteBuilder<T>(
      transitionDuration: resolve(const Duration(milliseconds: 340),
          reduceMotion: reduceMotion),
      reverseTransitionDuration: resolve(const Duration(milliseconds: 240),
          reduceMotion: reduceMotion),
      pageBuilder: (_, _, _) => page,
      transitionsBuilder: (_, animation, _, child) {
        if (reduceMotion) return child;
        final curved = CurvedAnimation(parent: animation, curve: silk);
        return FadeTransition(
          opacity: curved,
          child: SlideTransition(
            position: Tween<Offset>(
              begin: const Offset(0, 0.025),
              end: Offset.zero,
            ).animate(curved),
            child: ScaleTransition(
              scale: Tween<double>(begin: 0.965, end: 1.0).animate(curved),
              child: child,
            ),
          ),
        );
      },
    );
  }

  /// 独立弹窗转场（物理弹簧缩放 + 上移 + 柔和遮罩）。
  static Future<T?> showFluidDialog<T>({
    required BuildContext context,
    required WidgetBuilder builder,
    bool barrierDismissible = true,
    bool reduceMotion = false,
  }) {
    return showGeneralDialog<T>(
      context: context,
      barrierDismissible: barrierDismissible,
      barrierLabel: '关闭弹窗',
      barrierColor: Colors.black54,
      transitionDuration: resolve(const Duration(milliseconds: 280),
          reduceMotion: reduceMotion),
      pageBuilder: (ctx, _, _) => builder(ctx),
      transitionBuilder: (_, animation, _, child) {
        if (reduceMotion) return child;
        final curved = CurvedAnimation(
          parent: animation,
          curve: spring,
          reverseCurve: Curves.easeInCubic,
        );
        return FadeTransition(
          opacity: CurvedAnimation(parent: animation, curve: Curves.easeOut),
          child: SlideTransition(
            position: Tween<Offset>(
              begin: const Offset(0, 0.03),
              end: Offset.zero,
            ).animate(curved),
            child: ScaleTransition(
              scale: Tween<double>(begin: 0.92, end: 1.0).animate(curved),
              child: child,
            ),
          ),
        );
      },
    );
  }

  /// 独立遮罩/状态切换转场构建器。
  static Widget overlayTransition(Widget child, Animation<double> animation) {
    final curved = CurvedAnimation(parent: animation, curve: silk);
    return FadeTransition(
      opacity: curved,
      child: ScaleTransition(
        scale: Tween<double>(begin: 0.97, end: 1.0).animate(curved),
        child: child,
      ),
    );
  }
}

/// 轻盈触感按压缩放容器，提供独立流畅的微交互反馈。
class MoewTapScale extends StatefulWidget {
  const MoewTapScale({
    super.key,
    required this.child,
    this.onTap,
    this.reduceMotion = false,
    this.pressedScale = 0.95,
  });

  final Widget child;
  final VoidCallback? onTap;
  final bool reduceMotion;
  final double pressedScale;

  @override
  State<MoewTapScale> createState() => _MoewTapScaleState();
}

class _MoewTapScaleState extends State<MoewTapScale> {
  bool _pressed = false;

  @override
  Widget build(BuildContext context) {
    final enabled = widget.onTap != null;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTapDown: enabled ? (_) => setState(() => _pressed = true) : null,
      onTapUp: enabled ? (_) => setState(() => _pressed = false) : null,
      onTapCancel: enabled ? () => setState(() => _pressed = false) : null,
      onTap: widget.onTap,
      child: AnimatedScale(
        scale: _pressed && !widget.reduceMotion ? widget.pressedScale : 1.0,
        duration: MoewMotion.resolve(
          const Duration(milliseconds: 140),
          reduceMotion: widget.reduceMotion,
        ),
        curve: MoewMotion.silk,
        child: widget.child,
      ),
    );
  }
}
