/// Returns through CloudCLI's current page hierarchy, never browser history.
/// A ready bridge returns 1 when it handled back and 0 at the conversation list.
/// Older pages without the bridge return to the server root from a child URL.
Future<bool> returnToCloudCliParent({
  required Uri address,
  required Future<Object> Function(String) evaluate,
  required Future<String?> Function() currentUrl,
  required Future<void> Function(Uri) returnToRoot,
}) async {
  try {
    final result = await evaluate('''
(function () {
  var bridge = window.AgentRemoteBackBridge;
  if (!bridge || typeof bridge.handleBack !== 'function') return -1;
  return bridge.handleBack() ? 1 : 0;
})();
''');
    if (result == 1 || result == '1') return true;
    if (result == 0 || result == '0') return false;
  } catch (_) {
    // A loading page or an older server may not expose the bridge yet.
  }

  try {
    final url = await currentUrl();
    final current = url == null ? null : Uri.tryParse(url);
    if (current == null ||
        !current.hasAuthority ||
        current.origin != address.origin ||
        current.path.isEmpty ||
        current.path == '/') {
      return false;
    }
    await returnToRoot(address.resolve('/'));
    return true;
  } catch (_) {
    // A disposed or unavailable WebView must not leave back waiting forever.
    return false;
  }
}
