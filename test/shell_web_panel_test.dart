import 'package:agent_remote/main.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
// Platform interfaces are provided by the app's existing WebView dependency.
// ignore: depend_on_referenced_packages
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';

void main() {
  late _PanelPlatform platform;
  var exits = 0;
  const storage = MethodChannel('agent_remote/storage');

  setUp(() {
    platform = _PanelPlatform();
    WebViewPlatform.instance = platform;
    exits = 0;
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(storage, (_) async => null);
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'SystemNavigator.pop') exits++;
      return null;
    });
  });

  tearDown(() {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(storage, null);
    messenger.setMockMethodCallHandler(SystemChannels.platform, null);
  });

  testWidgets(
    'back and the Web close action dismiss the panel before exiting',
    (tester) async {
      await tester.pumpWidget(const CloudCliRemoteApp());
      await tester.pumpAndSettle();
      await tester.tap(find.text('手动输入地址'));
      await tester.pumpAndSettle();
      expect(find.text('Shell web panel'), findsOneWidget);
      expect(platform.controllers.single.html, contains('"type":"manual"'));

      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('Shell web panel'), findsNothing);
      expect(exits, 0);

      await tester.tap(find.text('手动输入地址'));
      await tester.pumpAndSettle();
      platform.controllers.last.channel!.onMessageReceived(
        const JavaScriptMessage(message: '{"action":"close"}'),
      );
      await tester.pumpAndSettle();
      expect(find.text('Shell web panel'), findsNothing);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(exits, 1);
    },
  );

  testWidgets('a WebView setup failure releases the panel lock for retry', (
    tester,
  ) async {
    platform.failSetup = true;
    await tester.pumpWidget(const CloudCliRemoteApp());
    await tester.pumpAndSettle();
    await tester.tap(find.text('手动输入地址'));
    await tester.pumpAndSettle();
    expect(find.text('Shell web panel'), findsNothing);
    expect(find.text('无法显示操作面板。'), findsOneWidget);

    platform.failSetup = false;
    await tester.tap(find.text('手动输入地址'));
    await tester.pumpAndSettle();
    expect(find.text('Shell web panel'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(exits, 0);
  });
}

class _PanelPlatform extends WebViewPlatform {
  final controllers = <_PanelController>[];
  bool failSetup = false;

  @override
  PlatformWebViewController createPlatformWebViewController(
    PlatformWebViewControllerCreationParams params,
  ) {
    final controller = _PanelController(params, failSetup);
    controllers.add(controller);
    return controller;
  }

  @override
  PlatformWebViewWidget createPlatformWebViewWidget(
    PlatformWebViewWidgetCreationParams params,
  ) => _PanelWidget(params);
}

class _PanelController extends PlatformWebViewController {
  _PanelController(super.params, this.failSetup) : super.implementation();

  final bool failSetup;
  String? html;
  JavaScriptChannelParams? channel;

  @override
  Future<void> setJavaScriptMode(JavaScriptMode javaScriptMode) async {
    if (failSetup) throw StateError('WebView unavailable');
  }

  @override
  Future<void> setBackgroundColor(Color color) async {}

  @override
  Future<void> addJavaScriptChannel(
    JavaScriptChannelParams javaScriptChannelParams,
  ) async {
    channel = javaScriptChannelParams;
  }

  @override
  Future<void> loadHtmlString(String html, {String? baseUrl}) async {
    this.html = html;
  }
}

class _PanelWidget extends PlatformWebViewWidget {
  _PanelWidget(super.params) : super.implementation();

  @override
  Widget build(BuildContext context) => const Text('Shell web panel');
}
