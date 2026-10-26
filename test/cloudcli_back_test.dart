import 'package:agent_remote/cloudcli_back.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final address = Uri.parse('http://100.101.102.103:3001');

  test(
    'the page bridge consumes back without consulting browser history',
    () async {
      for (final result in [1, '1']) {
        final handled = await returnToCloudCliParent(
          address: address,
          evaluate: (script) async {
            expect(script, contains('AgentRemoteBackBridge'));
            expect(script, isNot(contains('history')));
            return result;
          },
          currentUrl: () async => throw StateError('must not read the URL'),
          returnToRoot: (_) async => fail('must not leave the page'),
        );
        expect(handled, isTrue);
      }
    },
  );

  test(
    'the list root exits even with a selected session URL underneath',
    () async {
      for (final result in [0, '0']) {
        expect(
          await returnToCloudCliParent(
            address: address,
            evaluate: (_) async => result,
            currentUrl: () async => '$address/session/session-b',
            returnToRoot: (_) async =>
                fail('must not navigate from the list root'),
          ),
          isFalse,
        );
      }
    },
  );

  test(
    'an old page without a bridge returns from a session directly to root',
    () async {
      Uri? destination;
      expect(
        await returnToCloudCliParent(
          address: address,
          evaluate: (_) async => -1,
          currentUrl: () async =>
              '$address/session/session-b?provider=opencode',
          returnToRoot: (target) async => destination = target,
        ),
        isTrue,
      );
      expect(destination, address.resolve('/'));
    },
  );

  test('a failed bridge still uses the page root fallback', () async {
    Uri? destination;
    expect(
      await returnToCloudCliParent(
        address: address,
        evaluate: (_) async => throw StateError('page loading'),
        currentUrl: () async => '$address/session/session-b',
        returnToRoot: (target) async => destination = target,
      ),
      isTrue,
    );
    expect(destination, address.resolve('/'));
  });

  test(
    'an old root, blank page or foreign origin cannot go back into web history',
    () async {
      for (final url in [
        '$address/',
        'about:blank',
        'https://other.example/session/a',
        null,
      ]) {
        expect(
          await returnToCloudCliParent(
            address: address,
            evaluate: (_) async => -1,
            currentUrl: () async => url,
            returnToRoot: (_) async => fail('must not navigate'),
          ),
          isFalse,
        );
      }
    },
  );

  test(
    'WebView URL and fallback navigation failures finish the back request',
    () async {
      expect(
        await returnToCloudCliParent(
          address: address,
          evaluate: (_) async => -1,
          currentUrl: () async => throw StateError('disposed'),
          returnToRoot: (_) async {},
        ),
        isFalse,
      );
      expect(
        await returnToCloudCliParent(
          address: address,
          evaluate: (_) async => -1,
          currentUrl: () async => '$address/session/b',
          returnToRoot: (_) async => throw StateError('disposed'),
        ),
        isFalse,
      );
    },
  );
}
