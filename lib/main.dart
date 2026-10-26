import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'cloudcli_address.dart';
import 'cloudcli_back.dart';
import 'desktop_console.dart';
import 'offline_tts.dart';
import 'offline_voice_input.dart';
import 'qr_scanner_page.dart';
import 'shell_web_panel.dart';

const _defaultStatusBarColor = Color(0xFFF6F8FB);
const _shellBlue = Color(0xFF1675DF);

const _systemUiOverlayStyle = SystemUiOverlayStyle(
  statusBarColor: _defaultStatusBarColor,
  statusBarIconBrightness: Brightness.dark,
  statusBarBrightness: Brightness.light,
  systemNavigationBarColor: Colors.transparent,
  systemNavigationBarIconBrightness: Brightness.dark,
  systemNavigationBarDividerColor: Colors.transparent,
);

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  if (!Platform.isMacOS) {
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    SystemChrome.setSystemUIOverlayStyle(_systemUiOverlayStyle);
  }
  runApp(
    Platform.isMacOS ? const DesktopConsoleApp() : const CloudCliRemoteApp(),
  );
}

class CloudCliRemoteApp extends StatelessWidget {
  const CloudCliRemoteApp({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Agent 遥控台',
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      useMaterial3: true,
      colorScheme:
          ColorScheme.fromSeed(
            seedColor: _shellBlue,
            brightness: Brightness.light,
          ).copyWith(
            primary: _shellBlue,
            onPrimary: Colors.white,
            surface: Colors.white,
            onSurface: const Color(0xFF1F2937),
            onSurfaceVariant: const Color(0xFF536176),
            outlineVariant: const Color(0xFFDFE6EF),
          ),
      scaffoldBackgroundColor: _defaultStatusBarColor,
      cardTheme: CardThemeData(
        color: Colors.white,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: const BorderSide(color: Color(0xFFDFE6EF)),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 48),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
          ),
        ),
      ),
    ),
    home: const CloudCliHomePage(),
  );
}

class CloudCliHomePage extends StatefulWidget {
  const CloudCliHomePage({super.key});

  @override
  State<CloudCliHomePage> createState() => _CloudCliHomePageState();
}

class _CloudCliHomePageState extends State<CloudCliHomePage>
    with WidgetsBindingObserver {
  static const _storage = MethodChannel('agent_remote/storage');
  static const _notifications = MethodChannel('agent_remote/notifications');
  static const _microphone = MethodChannel('agent_remote/microphone');
  static const _filePicker = MethodChannel('agent_remote/file_picker');
  static const _shake = MethodChannel('agent_remote/shake');
  final List<Uri> _addresses = [];
  final AudioPlayer _ttsPlayer = AudioPlayer();
  final OfflineTtsService _offlineTts = OfflineTtsService();
  final OfflineVoiceInput _offlineVoiceInput = OfflineVoiceInput();
  Future<void> _voiceMessageQueue = Future<void>.value();
  int _ttsGeneration = 0;
  bool _modalOpen = false;
  WebViewController? _panelWeb;
  Completer<Map<String, dynamic>?>? _panelReply;
  Uri? _active;
  WebViewController? _web;
  Timer? _tokenTimer;
  Timer? _visibleSessionTimer;
  String? _token;
  String? _visibleSessionId;
  String? _pageError;
  bool _webReady = false;
  bool _pageLoading = false;
  int _pageProgress = 0;
  Timer? _pageWatchdog;
  bool _loading = true;
  bool _notificationsEnabled = false;
  bool _batteryUnrestricted = false;
  bool _syncingToken = false;
  bool _syncingVisibleSession = false;
  bool _rebuildBusy = false;
  bool _handlingBack = false;
  int _addressGeneration = 0;
  Color _statusBarColor = _defaultStatusBarColor;
  Map<String, dynamic>? _pendingNotificationTarget;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _notifications.setMethodCallHandler(_handleNativeNotification);
    unawaited(_consumePendingNotification());
    _ttsPlayer.onPlayerComplete.listen(
      (_) => _dispatchTtsEvent({'type': 'ended'}),
    );
    _shake.setMethodCallHandler(_handleShake);
    unawaited(_startShakeDetection());
    unawaited(_loadSaved());
  }

  Future<void> _handleShake(MethodCall call) async {
    if (call.method == 'onShake') unawaited(_showControlPanel());
  }

  Future<void> _dispatchNativeVoice(Map<String, dynamic> event) async {
    final controller = _web;
    if (controller == null || !_webReady) return;
    try {
      await controller.runJavaScript(
        'window.AgentRemoteVoiceBridge && '
        'window.AgentRemoteVoiceBridge.dispatch(${jsonEncode(event)});',
      );
    } catch (_) {}
  }

  /// Handles messages posted through the injected `AgentRemoteVoice` JavaScript
  /// channel: the page asks the shell to start or stop offline dictation.
  Future<void> _handleVoiceBridgeMessage(String message) async {
    try {
      final data = jsonDecode(message);
      if (data is! Map) return;
      switch (data['action']) {
        case 'start':
          final granted = await _microphone
                  .invokeMethod<bool>('requestPermission')
                  .catchError((_) => false) ??
              false;
          if (!granted) {
            await _dispatchNativeVoice(const {
              'type': 'error',
              'message': '未授予录音权限',
            });
            return;
          }
          await _offlineVoiceInput.start(
            onLevel: (level) =>
                _dispatchNativeVoice({'type': 'level', 'level': level}),
            onPartial: (text) =>
                _dispatchNativeVoice({'type': 'partial', 'text': text}),
            onRecognizerError: (message) => _dispatchNativeVoice({
              'type': 'recognizerError',
              'message': message,
            }),
          );
          await _dispatchNativeVoice(const {'type': 'ready'});
        case 'stop':
          await _dispatchNativeVoice(const {'type': 'processing'});
          final text = await _offlineVoiceInput.stop();
          await _dispatchNativeVoice(
            text.isEmpty
                ? const {'type': 'empty'}
                : {'type': 'final', 'text': text},
          );
        case 'cancel':
          await _offlineVoiceInput.cancel();
      }
    } catch (error) {
      await _dispatchNativeVoice({'type': 'error', 'message': '$error'});
    }
  }

  Future<void> _handleTtsBridgeMessage(String message) async {
    var generation = _ttsGeneration;
    try {
      final data = jsonDecode(message);
      if (data is! Map) return;
      if (data['action'] == 'stop') {
        _ttsGeneration++;
        await _ttsPlayer.stop();
        await _dispatchTtsEvent({'type': 'ended'});
        return;
      }
      if (data['action'] != 'speak' || data['text'] is! String) return;
      final text = (data['text'] as String).trim();
      if (text.isEmpty) return;
      generation = ++_ttsGeneration;
      await _ttsPlayer.stop();
      await _dispatchTtsEvent({'type': 'loading'});
      final path = await _offlineTts.synthesize(text);
      if (generation != _ttsGeneration) return;
      await _dispatchTtsEvent({'type': 'playing'});
      await _ttsPlayer.play(DeviceFileSource(path));
    } catch (error) {
      if (generation == _ttsGeneration) {
        await _dispatchTtsEvent({'type': 'error', 'message': '$error'});
      }
    }
  }

  Future<void> _dispatchTtsEvent(Map<String, dynamic> event) async {
    final controller = _web;
    if (controller == null || !_webReady) return;
    try {
      await controller.runJavaScript(
        'window.AgentRemoteTtsBridge && '
        'window.AgentRemoteTtsBridge.dispatch(${jsonEncode(event)});',
      );
    } catch (_) {}
  }

  Future<void> _handleNativeNotification(MethodCall call) async {
    if (call.method != 'notificationTapped') return;
    await _openNotificationTarget(
      Map<String, dynamic>.from(call.arguments as Map),
    );
  }

  Future<void> _consumePendingNotification() async {
    try {
      final target = await _notifications.invokeMapMethod<String, dynamic>(
        'takePendingNotification',
      );
      if (target != null) await _openNotificationTarget(target);
    } catch (_) {}
  }

  Future<void> _openNotificationTarget(Map<String, dynamic> target) async {
    final sessionId = target['sessionId'];
    if (sessionId is! String || sessionId.isEmpty) return;

    final address = _active;
    final controller = _web;
    if (address == null || controller == null) {
      _pendingNotificationTarget = target;
      return;
    }

    final provider = target['provider'];
    final sessionUri = address.resolve(
      '/session/${Uri.encodeComponent(sessionId)}',
    );
    const notificationProvider = {'claude', 'cursor', 'codex', 'gemini', 'antigravity', 'opencode'};
    final targetUri =
        provider is String && notificationProvider.contains(provider)
            ? sessionUri.replace(
                queryParameters: {'notificationProvider': provider},
              )
            : sessionUri;

    if (_pendingNotificationTarget?['sessionId'] == sessionId) {
      _pendingNotificationTarget = null;
    }
    try {
      if (!await _navigateWithinSpa(controller, address, targetUri)) {
        await controller.loadRequest(targetUri);
      }
      await _notifications.invokeMethod<void>('acknowledgeNotification', {
        'sessionId': sessionId,
        'provider': target['provider'],
      });
    } catch (_) {
      _pendingNotificationTarget = target;
    }
  }

  /// Switches sessions through the CloudCLI React Router instead of reloading
  /// the whole single-page app. Returns false when an in-place navigation is not
  /// possible yet (for example before the first page has finished loading).
  Future<bool> _navigateWithinSpa(
    WebViewController controller,
    Uri address,
    Uri target,
  ) async {
    if (!_webReady || _pageError != null) return false;
    try {
      final currentUrl = await controller.currentUrl();
      final current = currentUrl == null ? null : Uri.tryParse(currentUrl);
      if (current == null || current.origin != address.origin) return false;
      final destination =
          '${target.path}${target.hasQuery ? '?${target.query}' : ''}';
      final result = await controller.runJavaScriptReturningResult('''
(function () {
  try {
    var destination = ${jsonEncode(destination)};
    if (window.location.pathname + window.location.search === destination) return true;
    var state = Object.assign({}, window.history.state || {});
    state.idx = (typeof state.idx === 'number' ? state.idx : 0) + 1;
    state.key = Math.random().toString(36).slice(2);
    window.history.pushState(state, '', destination);
    window.dispatchEvent(new PopStateEvent('popstate', { state: state }));
    return true;
  } catch (e) {
    return false;
  }
})();
''');
      return result == true || result == 'true';
    } catch (_) {
      return false;
    }
  }

  Future<void> _handleBack() async {
    // Scanner routes keep Flutter's own back behavior. The shell panel is
    // HTML in a WebView and handles back here instead of using a native route.
    if (_modalOpen && _panelWeb != null) {
      _closeWebPanel();
      return;
    }
    if (_handlingBack ||
        _modalOpen ||
        !mounted ||
        ModalRoute.of(context)?.isCurrent != true) {
      return;
    }
    _handlingBack = true;
    final controller = _web;
    final address = _active;
    try {
      final handled = controller != null && address != null
          ? await returnToCloudCliParent(
              address: address,
              evaluate: controller.runJavaScriptReturningResult,
              currentUrl: controller.currentUrl,
              returnToRoot: (target) async {
                if (!mounted || controller != _web) return;
                if (!await _navigateWithinSpa(controller, address, target)) {
                  await controller.loadRequest(target);
                }
              },
            )
          : false;
      if (!handled &&
          mounted &&
          controller == _web &&
          !_modalOpen &&
          ModalRoute.of(context)?.isCurrent == true) {
        await SystemNavigator.pop();
      }
    } finally {
      _handlingBack = false;
    }
  }

  void _startPageWatchdog(int generation) {
    _pageWatchdog?.cancel();
    _pageWatchdog = Timer(const Duration(seconds: 45), () {
      if (!mounted || generation != _addressGeneration) return;
      if (!_pageLoading || _pageError != null) return;
      setState(() {
        _pageLoading = false;
        _pageError = '连接超时，请检查网络或地址后重试。';
      });
    });
  }

  Future<void> _startShakeDetection() async {
    if (!Platform.isAndroid) return;
    try {
      await _shake.invokeMethod<void>('start');
    } catch (_) {}
  }

  Future<void> _stopShakeDetection() async {
    if (!Platform.isAndroid) return;
    try {
      await _shake.invokeMethod<void>('stop');
    } catch (_) {}
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _tokenTimer?.cancel();
    _visibleSessionTimer?.cancel();
    _pageWatchdog?.cancel();
    _panelReply?.complete(null);
    unawaited(_stopShakeDetection());
    _shake.setMethodCallHandler(null);
    unawaited(_ttsPlayer.dispose());
    unawaited(_offlineVoiceInput.dispose());
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_startShakeDetection());
      _startVisibleSessionTracking();
      _startTokenTracking();
      unawaited(_syncToken());
      unawaited(_notifyWebResume());
      unawaited(_refreshBatteryStatus());
    } else {
      unawaited(_stopShakeDetection());
      _stopVisibleSessionTracking();
      // The token in localStorage cannot change while the app is paused, so
      // polling the WebView every 10s in the background only kept the CPU
      // awake without any benefit.
      _stopTokenTracking();
    }
  }

  void _startTokenTracking() {
    if (_tokenTimer != null ||
        _web == null ||
        WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed) {
      return;
    }
    _tokenTimer = Timer.periodic(
      const Duration(seconds: 10),
      (_) => unawaited(_syncToken()),
    );
  }

  void _stopTokenTracking() {
    _tokenTimer?.cancel();
    _tokenTimer = null;
  }

  void _startVisibleSessionTracking() {
    _visibleSessionTimer?.cancel();
    unawaited(_syncVisibleSession());
    _visibleSessionTimer = Timer.periodic(
      const Duration(seconds: 1),
      (_) => unawaited(_syncVisibleSession()),
    );
  }

  void _stopVisibleSessionTracking() {
    _visibleSessionTimer?.cancel();
    _visibleSessionTimer = null;
    _visibleSessionId = null;
    unawaited(_setVisibleSession(''));
  }

  Future<void> _setVisibleSession(String sessionId) async {
    try {
      await _notifications.invokeMethod<void>('setVisibleSession', {
        'sessionId': sessionId,
      });
    } catch (_) {}
  }

  Future<void> _syncVisibleSession() async {
    final controller = _web;
    if (_syncingVisibleSession ||
        controller == null ||
        WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed) {
      return;
    }

    _syncingVisibleSession = true;
    try {
      final url = await controller.currentUrl();
      if (!mounted ||
          controller != _web ||
          WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed) {
        return;
      }
      final segments =
          Uri.tryParse(url ?? '')?.pathSegments ?? const <String>[];
      final sessionIndex = segments.indexOf('session');
      final sessionId = sessionIndex >= 0 && sessionIndex + 1 < segments.length
          ? segments[sessionIndex + 1]
          : '';
      if (sessionId == _visibleSessionId) return;
      _visibleSessionId = sessionId;
      await _setVisibleSession(sessionId);
    } catch (_) {
      // The WebView may not have a URL yet; the next poll will retry.
    } finally {
      _syncingVisibleSession = false;
    }
  }

  Future<void> _confirmFileDownload(String message) async {
    try {
      final payload = jsonDecode(message) as Map<String, dynamic>;
      final rawUrl = payload['url'];
      final rawFileName = payload['fileName'];
      final baseUrl = _active;
      final controller = _web;
      final generation = _addressGeneration;
      if (rawUrl is! String ||
          rawFileName is! String ||
          baseUrl == null ||
          controller == null) {
        return;
      }

      final fileName = rawFileName.trim();
      final downloadUrl = baseUrl.resolve(rawUrl);
      if (fileName.isEmpty ||
          downloadUrl.origin != baseUrl.origin ||
          !['http', 'https'].contains(downloadUrl.scheme)) {
        _message('下载地址无效。');
        return;
      }

      final decision = await _showWebPanel({
        'type': 'confirm',
        'title': '下载文件？',
        'message': '是否下载“$fileName”？文件会保存到“下载”文件夹。',
        'confirmText': '下载',
      });
      if (decision?['action'] != 'confirm' ||
          !mounted ||
          _active != baseUrl ||
          _web != controller ||
          _addressGeneration != generation) {
        return;
      }

      await _syncToken();
      if (!mounted ||
          _active != baseUrl ||
          _web != controller ||
          _addressGeneration != generation) {
        return;
      }
      final token = _token;
      if (token == null) {
        _message('请先在 CloudCLI 中登录。');
        return;
      }

      await _notifications.invokeMethod<int>('enqueueDownload', {
        'url': downloadUrl.toString(),
        'baseUrl': baseUrl.toString(),
        'fileName': fileName,
        'mimeType': payload['mimeType'] is String ? payload['mimeType'] : '',
        'token': token,
      });
      if (mounted) _message('已开始下载：$fileName');
    } catch (error) {
      if (mounted) _message('无法开始下载：$error');
    }
  }

  Future<void> _loadSaved() async {
    try {
      final raw = await _storage.invokeMethod<String>('load');
      if (raw != null) {
        final saved = jsonDecode(raw) as Map<String, dynamic>;
        for (final value in (saved['addresses'] as List? ?? [])) {
          if (value is! String) continue;
          try {
            final uri = parseCloudCliAddress(value);
            if (!_addresses.contains(uri)) _addresses.add(uri);
          } on FormatException {
            // Ignore addresses saved by an older or malformed version.
          }
        }
        _notificationsEnabled = saved['notificationsEnabled'] == true;
        final preferred = saved['active'];
        if (preferred is String) {
          try {
            final uri = parseCloudCliAddress(preferred);
            if (_addresses.contains(uri)) _active = uri;
          } on FormatException {
            // Fall back to the latest valid address.
          }
        }
      }
    } catch (_) {
      // The connection screen remains usable if Android storage is unavailable.
    }
    if (!mounted) return;
    final initial = _active ?? (_addresses.isEmpty ? null : _addresses.first);
    setState(() => _loading = false);
    if (initial != null) await _selectAddress(initial, save: false);
    await _refreshBatteryStatus();
  }

  Future<void> _save() async {
    try {
      await _storage.invokeMethod<void>('save', {
        'value': jsonEncode({
          'active': _active?.toString(),
          'addresses': _addresses.map((address) => address.toString()).toList(),
          'notificationsEnabled': _notificationsEnabled,
        }),
      });
    } catch (_) {}
  }

  Color get _visibleChromeColor =>
      _panelWeb != null ||
          _loading ||
          _pageLoading ||
          _pageError != null ||
          _web == null
      ? _defaultStatusBarColor
      : _statusBarColor;

  SystemUiOverlayStyle get _overlayStyle {
    final isBright = _visibleChromeColor.computeLuminance() > 0.5;
    return SystemUiOverlayStyle(
      statusBarColor: _visibleChromeColor,
      statusBarIconBrightness: isBright ? Brightness.dark : Brightness.light,
      statusBarBrightness: isBright ? Brightness.light : Brightness.dark,
      systemNavigationBarColor: Colors.transparent,
      systemNavigationBarIconBrightness: isBright
          ? Brightness.dark
          : Brightness.light,
      systemNavigationBarDividerColor: Colors.transparent,
    );
  }

  static const _themeWatcherScript = r'''
(function () {
  function post() {
    try {
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta && meta.content && window.AgentRemoteTheme) {
        window.AgentRemoteTheme.postMessage(String(meta.content));
      }
    } catch (e) {}
  }
  try {
    if (!window.__agentRemoteThemeWatching) {
      window.__agentRemoteThemeWatching = true;
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta && window.MutationObserver) {
        new MutationObserver(post).observe(meta, {
          attributes: true,
          attributeFilter: ['content'],
        });
      }
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq && mq.addEventListener) {
        mq.addEventListener('change', function () { setTimeout(post, 80); });
      }
    }
  } catch (e) {}
  post();
})();
''';

  Future<void> _installThemeWatcher() async {
    final controller = _web;
    if (controller == null) return;
    try {
      await controller.runJavaScript(_themeWatcherScript);
    } catch (_) {}
  }

  void _applyThemeColor(String raw) {
    final color = _parseCssColor(raw);
    if (color == null || color == _statusBarColor || !mounted) return;
    setState(() => _statusBarColor = color);
  }

  static Color? _parseCssColor(String value) {
    final text = value.trim().toLowerCase();
    if (text.startsWith('#')) {
      var hex = text.substring(1);
      if (hex.length == 3) {
        hex = hex.split('').map((char) => '$char$char').join();
      }
      if (hex.length == 6) {
        final parsed = int.tryParse(hex, radix: 16);
        if (parsed != null) return Color(0xFF000000 | parsed);
      } else if (hex.length == 8) {
        final parsed = int.tryParse(hex, radix: 16);
        if (parsed != null) return Color(parsed);
      }
      return null;
    }
    final match = RegExp(r'rgba?\(([^)]+)\)').firstMatch(text);
    if (match != null) {
      final parts = match.group(1)!.split(',').map((part) => part.trim());
      final channels = parts.take(3).map(int.tryParse).toList();
      if (channels.length == 3 && !channels.contains(null)) {
        return Color.fromARGB(
          255,
          channels[0]!.clamp(0, 255).toInt(),
          channels[1]!.clamp(0, 255).toInt(),
          channels[2]!.clamp(0, 255).toInt(),
        );
      }
    }
    return null;
  }

  Future<void> _selectAddress(
    Uri address, {
    bool save = true,
    String? pairToken,
  }) async {
    final generation = ++_addressGeneration;
    _stopVisibleSessionTracking();
    var pairClaiming = false;
    var pairClaimed = false;
    _tokenTimer?.cancel();
    _token = null;
    if (_notificationsEnabled) {
      await _notifications.invokeMethod<void>('stop');
    }
    if (generation != _addressGeneration) return;
    _addresses.remove(address);
    _addresses.insert(0, address);
    final controller = WebViewController(
      onPermissionRequest: (request) async {
        if (request.types.length != 1 ||
            !request.types.contains(
              WebViewPermissionResourceType.microphone,
            )) {
          await request.deny();
          return;
        }
        if (Platform.isAndroid) {
          final granted = await _microphone
                  .invokeMethod<bool>('requestPermission')
                  .catchError((_) => false) ??
              false;
          if (!granted) {
            await request.deny();
            return;
          }
        }
        await request.grant();
      },
    )
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(_defaultStatusBarColor)
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) {
            final target = Uri.tryParse(request.url);
            if (target == null) return NavigationDecision.prevent;
            if (target.origin == address.origin) {
              return NavigationDecision.navigate;
            }
            if (target.scheme == 'http' || target.scheme == 'https') {
              unawaited(
                launchUrl(target, mode: LaunchMode.externalApplication),
              );
            }
            return NavigationDecision.prevent;
          },
          onPageStarted: (_) {
            if (generation != _addressGeneration || !mounted) return;
            setState(() {
              _pageLoading = true;
              _pageProgress = 0;
            });
            _startPageWatchdog(generation);
          },
          onProgress: (progress) {
            if (generation != _addressGeneration ||
                !mounted ||
                progress == _pageProgress) {
              return;
            }
            setState(() => _pageProgress = progress);
          },
          onPageFinished: (_) {
            if (generation == _addressGeneration) {
              _webReady = true;
              _pageWatchdog?.cancel();
            }
            if (mounted) setState(() => _pageLoading = false);
            unawaited(_syncToken());
            unawaited(_syncVisibleSession());
            unawaited(_installThemeWatcher());
            if (pairToken != null &&
                !pairClaiming &&
                !pairClaimed &&
                _pageError == null &&
                generation == _addressGeneration) {
              pairClaiming = true;
              unawaited(
                _claimPairing(address, pairToken).then((claimed) {
                  pairClaimed = claimed;
                  pairClaiming = false;
                }),
              );
            }
          },
          onWebResourceError: (error) {
            if (error.isForMainFrame == true && mounted) {
              _pageWatchdog?.cancel();
              setState(() {
                _pageLoading = false;
                _pageError = error.description;
              });
            }
          },
        ),
      );
    if (Platform.isAndroid) {
      await controller.addJavaScriptChannel(
        'AgentRemoteTts',
        onMessageReceived: (message) =>
            unawaited(_handleTtsBridgeMessage(message.message)),
      );
      await (controller.platform as AndroidWebViewController)
          .setOnShowFileSelector((params) async {
        try {
          return await _filePicker.invokeListMethod<String>('pickFiles', {
                'acceptTypes': params.acceptTypes,
                'allowMultiple': params.mode == FileSelectorMode.openMultiple,
              }) ??
              const [];
        } on PlatformException {
          return const [];
        }
      });
      await controller.addJavaScriptChannel(
        'AgentRemoteDownload',
        onMessageReceived: (message) =>
            unawaited(_confirmFileDownload(message.message)),
      );
      await controller.addJavaScriptChannel(
        'AgentRemoteVoice',
        onMessageReceived: (message) {
          _voiceMessageQueue = _voiceMessageQueue
              .then((_) => _handleVoiceBridgeMessage(message.message))
              .catchError((Object _) {});
        },
      );
    }
    await controller.addJavaScriptChannel(
      'AgentRemoteTheme',
      onMessageReceived: (message) => _applyThemeColor(message.message),
    );
    if (!mounted || generation != _addressGeneration) return;
    setState(() {
      _active = address;
      _web = controller;
      _pageError = null;
      _webReady = false;
      _pageLoading = true;
      _pageProgress = 0;
    });
    _startPageWatchdog(generation);
    await controller.loadRequest(address);
    if (generation != _addressGeneration) return;
    final pendingNotification = _pendingNotificationTarget;
    if (pendingNotification != null) {
      _pendingNotificationTarget = null;
      await _openNotificationTarget(pendingNotification);
      if (generation != _addressGeneration) return;
    }
    if (WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed) {
      _startVisibleSessionTracking();
    }
    _startTokenTracking();
    if (save) unawaited(_save());
  }

  Future<bool> _claimPairing(Uri address, String token) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 5);
    try {
      final request = await client.postUrl(
        address.resolve('/api/desktop-pairing/claim'),
      );
      request.headers.contentType = ContentType.json;
      request.write(jsonEncode({'token': token}));
      final response = await request.close();
      await response.drain<void>();
      return response.statusCode == HttpStatus.ok;
    } catch (_) {
      return false;
    } finally {
      client.close();
    }
  }

  Future<void> _syncToken() async {
    if (_syncingToken || _web == null || _active == null) return;
    _syncingToken = true;
    final controller = _web!;
    try {
      final result = await controller.runJavaScriptReturningResult(
        "localStorage.getItem('auth-token')",
      );
      if (controller != _web) return;
      String? next;
      if (result is String) {
        try {
          final decoded = jsonDecode(result);
          next = decoded is String ? decoded : null;
        } on FormatException {
          next = result;
        }
      }
      if (next != null && next.split('.').length != 3) next = null;
      if (next == _token) return;
      _token = next;
      if (!_notificationsEnabled) return;
      if (next == null) {
        await _notifications.invokeMethod<void>('stop');
      } else {
        await _startNotifications();
      }
    } catch (_) {
      // The login page has no token yet; the next page load or timer retries.
    } finally {
      _syncingToken = false;
    }
  }

  /// Tells the CloudCLI page it has been resumed so it can reconcile its
  /// sidebar without a manual refresh. The Android activity returning to the
  /// foreground does not reliably emit `visibilitychange` inside the WebView,
  /// so the shell dispatches an explicit event the page listens for.
  Future<void> _notifyWebResume() async {
    final controller = _web;
    if (controller == null || !_webReady) return;
    try {
      await controller.runJavaScript(
        "window.dispatchEvent(new Event('agentremote:resume'));",
      );
    } catch (_) {}
  }

  Future<void> _startNotifications() async {
    final address = _active;
    final token = _token;
    if (address == null || token == null) return;
    await _notifications.invokeMethod<void>('start', {
      'url': address.toString(),
      'token': token,
    });
  }

  Future<void> _toggleNotifications(bool enabled) async {
    if (enabled) {
      await _syncToken();
      if (_token == null) {
        _message('请先在 CloudCLI 中登录，再开启后台通知。');
        return;
      }
      final granted = await _notifications.invokeMethod<bool>(
        'requestPermission',
      );
      if (granted != true) {
        _message('请在系统设置中允许通知。');
        return;
      }
      await _startNotifications();
    } else {
      await _notifications.invokeMethod<void>('stop');
    }
    if (!mounted) return;
    setState(() => _notificationsEnabled = enabled);
    unawaited(_save());
  }

  Future<void> _refreshBatteryStatus() async {
    try {
      final ignored = await _notifications.invokeMethod<bool>(
        'batteryUnrestricted',
      );
      if (mounted) setState(() => _batteryUnrestricted = ignored == true);
    } catch (_) {}
  }

  /// Asks the Mac's CloudCLI server to rebuild from source and restart itself.
  /// The phone cannot touch the Mac's filesystem, so the server runs the build
  /// and then relaunches through the console's launchd job.
  Future<void> _rebuildAndRestartServer() async {
    if (_rebuildBusy || !mounted) return;
    final address = _active;
    if (address == null) {
      _message('请先连接 CloudCLI 服务。');
      return;
    }
    await _syncToken();
    final token = _token;
    if (token == null) {
      _message('请先在 CloudCLI 中登录。');
      return;
    }
    if (!mounted) return;
    final decision = await _showWebPanel({
      'type': 'confirm',
      'title': '重新构建并重启 CloudCLI？',
      'message': 'Mac 上的服务将重新构建前端和后端并自动重启，正在进行的任务会中断。'
          '构建可能需要一到几分钟，期间请保持连接。',
      'confirmText': '开始重建',
    });
    if (decision?['action'] != 'confirm' || !mounted) return;
    setState(() => _rebuildBusy = true);
    _message('正在重新构建 CloudCLI，完成后会自动重启…');
    try {
      final body = await _postSystemRebuild(address, token);
      final result = jsonDecode(body) as Map<String, dynamic>;
      if (result['success'] != true) {
        final details =
            (result['errorOutput'] ?? result['output'] ?? result['error'] ?? '')
                .toString()
                .trim();
        _message('重新构建失败：${details.isEmpty ? '请查看 Mac 日志' : details}');
        return;
      }
      if (result['restarting'] == true) {
        await _waitForServerRestart(address);
      } else {
        _message('重新构建完成。请到 Mac 控制台手动重启后台服务。');
      }
    } catch (error) {
      _message('重新构建请求失败：$error');
    } finally {
      if (mounted) setState(() => _rebuildBusy = false);
    }
  }

  /// Sends the authenticated rebuild request. The build runs before the server
  /// answers, so this call can take a minute or more.
  Future<String> _postSystemRebuild(Uri address, String token) async {
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 10);
    try {
      final request = await client.postUrl(
        address.resolve('/api/system/rebuild'),
      );
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
      request.headers.contentType = ContentType.json;
      request.write('{}');
      final response = await request.close();
      final body = await utf8.decoder.bind(response).join();
      if (response.statusCode != HttpStatus.ok && body.isEmpty) {
        throw StateError('服务返回 ${response.statusCode}');
      }
      return body;
    } finally {
      client.close();
    }
  }

  /// Waits for the relaunched server by polling `/health`, then reloads the
  /// WebView so it reconnects to the freshly built bundle.
  Future<void> _waitForServerRestart(Uri address) async {
    _message('CloudCLI 正在重启，等待服务恢复…');
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 3);
    try {
      // The launchd restart is scheduled a moment after the response, so give
      // it time to stop the old process before probing the health endpoint.
      await Future<void>.delayed(const Duration(seconds: 4));
      for (var attempt = 0; attempt < 120; attempt++) {
        if (!mounted) return;
        try {
          final request = await client.getUrl(address.resolve('/health'));
          final response = await request.close();
          await response.drain<void>();
          if (response.statusCode == HttpStatus.ok) {
            final controller = _web;
            if (controller != null && mounted) {
              // The WebView errored while the server was down; clear that
              // overlay before reloading so the fresh page is visible.
              setState(() {
                _pageError = null;
                _pageLoading = true;
                _pageProgress = 0;
              });
              _startPageWatchdog(_addressGeneration);
              await controller.reload();
            }
            _message('CloudCLI 已重新构建并重启。');
            return;
          }
        } catch (_) {
          // Still building or between launchd restarts.
        }
        await Future<void>.delayed(const Duration(seconds: 1));
      }
      _message('等待服务重启超时，请稍后手动刷新。');
    } finally {
      client.close();
    }
  }

  void _message(String value) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(value)));
  }

  Future<Map<String, dynamic>?> _showWebPanel(Map<String, Object?> data) async {
    if (!mounted || _modalOpen) return null;
    _modalOpen = true;
    final reply = Completer<Map<String, dynamic>?>();
    try {
      final controller = WebViewController();
      await controller.setJavaScriptMode(JavaScriptMode.unrestricted);
      await controller.setBackgroundColor(_defaultStatusBarColor);
      await controller.addJavaScriptChannel(
        'AgentRemoteShell',
        onMessageReceived: (message) {
          if (controller != _panelWeb || reply.isCompleted) return;
          try {
            final value = jsonDecode(message.message);
            if (value is Map && value['action'] is String) {
              _closeWebPanel(Map<String, dynamic>.from(value));
            }
          } catch (_) {}
        },
      );
      if (!mounted) {
        _modalOpen = false;
        return null;
      }
      _panelReply = reply;
      setState(() => _panelWeb = controller);
      await controller.loadHtmlString(shellWebPanelHtml(data));
    } catch (_) {
      _closeWebPanel();
      _message('无法显示操作面板。');
      return null;
    }
    return reply.future;
  }

  void _closeWebPanel([Map<String, dynamic>? result]) {
    final reply = _panelReply;
    _panelReply = null;
    _modalOpen = false;
    if (mounted) setState(() => _panelWeb = null);
    if (reply != null && !reply.isCompleted) reply.complete(result);
  }

  Future<void> _scan() async {
    final connection = await Navigator.of(context).push<CloudCliQrConnection>(
      MaterialPageRoute(builder: (_) => const QrScannerPage()),
    );
    if (connection != null) {
      await _selectAddress(connection.address, pairToken: connection.pairToken);
    }
  }

  Future<void> _addManually() async {
    final result = await _showWebPanel({'type': 'manual'});
    if (result?['action'] != 'submit') return;
    try {
      await _selectAddress(
        parseCloudCliAddress(result?['value'] as String? ?? ''),
      );
    } on FormatException catch (error) {
      _message(error.message);
    }
  }

  Future<void> _showAddresses() async {
    while (mounted) {
      final result = await _showWebPanel({
        'type': 'addresses',
        'addresses': [
          for (final address in _addresses)
            {
              'host': address.host,
              'url': address.toString(),
              'active': address == _active,
            },
        ],
      });
      final action = result?['action'];
      if (action == 'select' || action == 'remove') {
        final index = int.tryParse(result?['value']?.toString() ?? '');
        if (index == null || index < 0 || index >= _addresses.length) return;
        final address = _addresses[index];
        if (action == 'select') {
          await _selectAddress(address);
          return;
        }
        final wasActive = address == _active;
        setState(() => _addresses.removeAt(index));
        unawaited(_save());
        if (wasActive) {
          final next = _addresses.isEmpty ? null : _addresses.first;
          if (next == null) {
            _stopTokenTracking();
            _stopVisibleSessionTracking();
            _web = null;
            _active = null;
            _token = null;
            unawaited(_notifications.invokeMethod<void>('stop'));
            setState(() {});
          } else {
            await _selectAddress(next);
            return;
          }
        }
        continue;
      }
      if (action == 'scan') await _scan();
      if (action == 'manual') await _addManually();
      return;
    }
  }

  Future<void> _showSettings() async {
    await _refreshBatteryStatus();
    while (mounted) {
      final result = await _showWebPanel({
        'type': 'settings',
        'notifications': _notificationsEnabled,
        'battery': _batteryUnrestricted,
      });
      switch (result?['action']) {
        case 'toggle':
          try {
            await _toggleNotifications(!_notificationsEnabled);
          } catch (error) {
            _message('无法开启通知：$error');
          }
        case 'battery':
          await _notifications.invokeMethod<void>('openBatterySettings');
          return;
        case 'notificationSettings':
          await _notifications.invokeMethod<void>('openNotificationSettings');
          return;
        case 'rebuild':
          await _rebuildAndRestartServer();
          return;
        default:
          return;
      }
    }
  }

  Future<void> _showControlPanel() async {
    if (_modalOpen || !mounted) return;
    final route = ModalRoute.of(context);
    if (route != null && !route.isCurrent) return;
    final result = await _showWebPanel({
      'type': 'control',
      'host': _active?.host,
      'notifications': _notificationsEnabled,
    });
    if (!mounted) return;
    switch (result?['action']) {
      case 'switchServer':
        await _showAddresses();
      case 'scan':
        await _scan();
      case 'manual':
        await _addManually();
      case 'settings':
        await _showSettings();
      case 'rebuild':
        await _rebuildAndRestartServer();
    }
  }

  Widget _shellCard(List<Widget> children) => Center(
    child: SingleChildScrollView(
      padding: const EdgeInsets.all(24),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 440),
        child: Card(
          margin: EdgeInsets.zero,
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: children,
            ),
          ),
        ),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final textTheme = Theme.of(context).textTheme;
    final detailStyle = textTheme.bodyMedium?.copyWith(
      color: const Color(0xFF536176),
    );
    final Widget body;
    if (_loading) {
      body = const Center(child: CircularProgressIndicator());
    } else if (_active == null || _web == null) {
      body = _shellCard([
        const Center(
          child: CircleAvatar(
            radius: 36,
            backgroundColor: Color(0xFFEDF4FE),
            child: Icon(Icons.computer_rounded, size: 34, color: _shellBlue),
          ),
        ),
        const SizedBox(height: 24),
        Text(
          '连接你的 CloudCLI 服务',
          textAlign: TextAlign.center,
          style: textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w700),
        ),
        const SizedBox(height: 10),
        Text(
          '扫描电脑端二维码，或输入本地、Tailscale 服务地址。',
          textAlign: TextAlign.center,
          style: detailStyle,
        ),
        const SizedBox(height: 28),
        FilledButton.icon(
          onPressed: _scan,
          icon: const Icon(Icons.qr_code_scanner),
          label: const Text('扫描二维码'),
        ),
        const SizedBox(height: 8),
        TextButton(onPressed: _addManually, child: const Text('手动输入地址')),
      ]);
    } else {
      body = Stack(
        children: [
          WebViewWidget(key: ValueKey(_active), controller: _web!),
          if (_pageLoading && _pageError == null)
            Positioned.fill(
              child: ColoredBox(
                color: _defaultStatusBarColor,
                child: _shellCard([
                  Center(
                    child: SizedBox(
                      width: 40,
                      height: 40,
                      child: CircularProgressIndicator(
                        value: _pageProgress > 0 ? _pageProgress / 100 : null,
                        strokeWidth: 3,
                      ),
                    ),
                  ),
                  const SizedBox(height: 24),
                  Text(
                    '正在连接 CloudCLI',
                    textAlign: TextAlign.center,
                    style: textTheme.titleLarge,
                  ),
                  const SizedBox(height: 8),
                  Text(
                    _active?.host ?? '',
                    textAlign: TextAlign.center,
                    style: detailStyle,
                  ),
                  if (_pageProgress > 0) ...[
                    const SizedBox(height: 8),
                    Text(
                      '$_pageProgress%',
                      textAlign: TextAlign.center,
                      style: detailStyle,
                    ),
                  ],
                  const SizedBox(height: 16),
                  TextButton(
                    onPressed: () => unawaited(_showAddresses()),
                    child: const Text('切换服务器'),
                  ),
                ]),
              ),
            ),
          if (_pageError != null)
            Positioned.fill(
              child: ColoredBox(
                color: _defaultStatusBarColor,
                child: _shellCard([
                  const Icon(
                    Icons.wifi_off_rounded,
                    size: 36,
                    color: Color(0xFF536176),
                  ),
                  const SizedBox(height: 20),
                  Text(
                    '无法连接 CloudCLI',
                    textAlign: TextAlign.center,
                    style: textTheme.titleLarge,
                  ),
                  const SizedBox(height: 10),
                  Text(
                    _pageError!,
                    textAlign: TextAlign.center,
                    style: detailStyle,
                  ),
                  const SizedBox(height: 24),
                  FilledButton.icon(
                    onPressed: () {
                      setState(() {
                        _pageError = null;
                        _pageLoading = true;
                        _pageProgress = 0;
                      });
                      _startPageWatchdog(_addressGeneration);
                      unawaited(_web!.reload());
                    },
                    icon: const Icon(Icons.refresh_rounded),
                    label: const Text('重试'),
                  ),
                  const SizedBox(height: 8),
                  TextButton(
                    onPressed: () => unawaited(_showAddresses()),
                    child: const Text('切换服务器'),
                  ),
                ]),
              ),
            ),
        ],
      );
    }
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: _overlayStyle,
      child: PopScope(
        canPop: false,
        onPopInvokedWithResult: (didPop, _) async {
          if (didPop) return;
          await _handleBack();
        },
        child: Scaffold(
          backgroundColor: _visibleChromeColor,
          body: Stack(
            children: [
              Column(
                children: [
                  Container(
                    height: MediaQuery.paddingOf(context).top,
                    color: _visibleChromeColor,
                  ),
                  Expanded(child: SafeArea(top: false, child: body)),
                ],
              ),
              if (_panelWeb != null)
                Positioned.fill(
                  child: SafeArea(
                    child: WebViewWidget(
                      key: ValueKey(_panelWeb),
                      controller: _panelWeb!,
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
