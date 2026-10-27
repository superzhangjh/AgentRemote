import 'dart:async';

import 'package:agent_remote/main.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets(
    'native sheets pop normally and overlapping root backs exit once',
    (tester) async {
      var exits = 0;
      final exitCompleter = Completer<void>();
      const storage = MethodChannel('agent_remote/storage');
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        storage,
        (_) async => null,
      );
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'SystemNavigator.pop') {
            exits += 1;
            await exitCompleter.future;
          }
          return null;
        },
      );
      addTearDown(() {
        tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          storage,
          null,
        );
        tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          null,
        );
      });

      await tester.pumpWidget(const CloudCliRemoteApp());
      await tester.pumpAndSettle();
      final sheet = showModalBottomSheet<void>(
        context: tester.element(find.byType(CloudCliHomePage)),
        builder: (_) => const Text('Native sheet'),
      );
      await tester.pumpAndSettle();
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      await sheet;
      expect(find.text('Native sheet'), findsNothing);
      expect(exits, 0);

      await tester.binding.handlePopRoute();
      await tester.pump();
      await tester.binding.handlePopRoute();
      await tester.pump();
      expect(exits, 1);
      exitCompleter.complete();
      await tester.pumpAndSettle();
    },
  );
}
