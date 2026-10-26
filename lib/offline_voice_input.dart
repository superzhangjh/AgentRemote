import 'dart:async';
import 'dart:io';
import 'dart:isolate';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:record/record.dart';
import 'package:sherpa_onnx/sherpa_onnx.dart' as sherpa;

class OfflineVoiceInput {
  static const _modelAssets = [
    'encoder.int8.onnx',
    'decoder.onnx',
    'joiner.int8.onnx',
    'tokens.txt',
  ];

  AudioRecorder _recorder = AudioRecorder();
  final List<Uint8List> _chunks = [];
  StreamSubscription<Uint8List>? _subscription;
  Future<String>? _modelDirFuture;
  bool _recording = false;
  ReceivePort? _recognitionEvents;
  Isolate? _recognitionIsolate;
  SendPort? _recognitionCommands;
  Completer<void>? _recognitionStopped;
  void Function(double)? _onLevel;
  void Function(String)? _onPartial;
  void Function(String)? _onRecognizerError;
  DateTime _lastLevelUpdate = DateTime.fromMillisecondsSinceEpoch(0);

  Future<void> start({
    void Function(double)? onLevel,
    void Function(String)? onPartial,
    void Function(String)? onRecognizerError,
  }) async {
    if (_recording) return;
    final modelDir = await _ensureModel();
    if (!await _recorder.hasPermission()) {
      throw StateError('未授予录音权限');
    }
    _onLevel = onLevel;
    _onPartial = onPartial;
    _onRecognizerError = onRecognizerError;
    await _startRecognitionWorker(modelDir);
    try {
      final stream = await _recorder.startStream(
        const RecordConfig(
          encoder: AudioEncoder.pcm16bits,
          sampleRate: 16000,
          numChannels: 1,
          autoGain: true,
          echoCancel: true,
          noiseSuppress: true,
          streamBufferSize: 4096,
          androidConfig: AndroidRecordConfig(
            audioSource: AndroidAudioSource.voiceRecognition,
          ),
        ),
      );
      _chunks.clear();
      _subscription = stream.listen(_handleAudioChunk);
      _recording = true;
      _activeModelDir = modelDir;
    } catch (_) {
      try {
        await _recorder.cancel();
      } catch (_) {}
      try {
        await _subscription?.cancel();
      } catch (_) {}
      _subscription = null;
      _recording = false;
      await _resetRecorder();
      await _stopRecognitionWorker();
      _onLevel = null;
      _onPartial = null;
      _onRecognizerError = null;
      rethrow;
    }
  }

  String? _activeModelDir;

  Future<String> stop() async {
    if (!_recording) return '';
    try {
      await _recorder.stop();
    } catch (_) {
      try {
        await _recorder.cancel();
      } catch (_) {}
    } finally {
      try {
        await _subscription?.cancel();
      } catch (_) {}
      _subscription = null;
      _recording = false;
      await _resetRecorder();
    }
    await _stopRecognitionWorker();

    final size = _chunks.fold<int>(0, (total, chunk) => total + chunk.length);
    final pcm = Uint8List(size);
    var offset = 0;
    for (final chunk in _chunks) {
      pcm.setRange(offset, offset + chunk.length, chunk);
      offset += chunk.length;
    }
    _chunks.clear();
    final modelDir = _activeModelDir;
    _activeModelDir = null;
    _onLevel = null;
    _onPartial = null;
    _onRecognizerError = null;
    if (pcm.lengthInBytes < 8000) return '';
    if (modelDir == null) throw StateError('语音模型未就绪');
    return Isolate.run(() => _recognize(pcm, modelDir));
  }

  Future<void> cancel() async {
    try {
      if (_recording) await _recorder.cancel();
    } catch (_) {
      // Dispose below still releases the Android AudioRecord on plugin errors.
    } finally {
      try {
        await _subscription?.cancel();
      } catch (_) {}
      _subscription = null;
      _chunks.clear();
      _recording = false;
      await _resetRecorder();
    }
    await _stopRecognitionWorker();
    _activeModelDir = null;
    _onLevel = null;
    _onPartial = null;
    _onRecognizerError = null;
  }

  Future<void> dispose() async {
    await cancel();
    await _recorder.dispose();
  }

  Future<void> _resetRecorder() async {
    final recorder = _recorder;
    _recorder = AudioRecorder();
    try {
      await recorder.dispose();
    } catch (_) {}
  }

  Future<void> _startRecognitionWorker(String modelDir) async {
    final events = ReceivePort();
    final ready = Completer<void>();
    _recognitionEvents = events;
    events.listen((message) {
      if (message is! Map) return;
      switch (message['type']) {
        case 'ready':
          _recognitionCommands = message['port'] as SendPort;
          if (!ready.isCompleted) ready.complete();
          break;
        case 'partial':
          final text = (message['text'] as String?)?.trim() ?? '';
          if (text.isNotEmpty) _onPartial?.call(text);
          break;
        case 'stopped':
          if (!ready.isCompleted) ready.completeError(StateError('识别服务启动失败'));
          if (!(_recognitionStopped?.isCompleted ?? true)) {
            _recognitionStopped!.complete();
          }
          break;
        case 'error':
          _onRecognizerError?.call('${message['message']}');
          if (!ready.isCompleted) {
            ready.completeError(StateError('${message['message']}'));
          }
          break;
      }
    });
    _recognitionStopped = Completer<void>();
    _recognitionIsolate = await Isolate.spawn(
      _recognitionWorker,
      [events.sendPort, modelDir],
    );
    try {
      await ready.future;
    } catch (_) {
      _recognitionIsolate?.kill(priority: Isolate.immediate);
      events.close();
      _recognitionEvents = null;
      _recognitionIsolate = null;
      _recognitionStopped = null;
      rethrow;
    }
  }

  Future<void> _stopRecognitionWorker() async {
    final isolate = _recognitionIsolate;
    if (isolate == null) return;
    _recognitionCommands?.send('stop');
    try {
      await _recognitionStopped?.future.timeout(const Duration(seconds: 3));
    } on TimeoutException {
      isolate.kill(priority: Isolate.immediate);
    }
    _recognitionEvents?.close();
    _recognitionEvents = null;
    _recognitionIsolate = null;
    _recognitionCommands = null;
    _recognitionStopped = null;
  }

  void _handleAudioChunk(Uint8List chunk) {
    _chunks.add(chunk);
    _recognitionCommands?.send(chunk);
    final now = DateTime.now();
    if (now.difference(_lastLevelUpdate).inMilliseconds < 80) return;
    _lastLevelUpdate = now;
    final bytes = ByteData.sublistView(chunk);
    var power = 0.0;
    final count = chunk.lengthInBytes ~/ 2;
    for (var i = 0; i < count; i++) {
      final sample = bytes.getInt16(i * 2, Endian.little) / 32768.0;
      power += sample * sample;
    }
    final rms = count == 0 ? 0.0 : math.sqrt(power / count);
    _onLevel?.call((rms * 8).clamp(0.0, 1.0).toDouble());
  }

  Future<String> _ensureModel() async {
    final pending = _modelDirFuture;
    if (pending != null) return pending;
    final copy = _copyModelAssets();
    _modelDirFuture = copy;
    try {
      return await copy;
    } catch (_) {
      _modelDirFuture = null;
      rethrow;
    }
  }

  Future<String> _copyModelAssets() async {
    final root = Directory(
      p.join((await getApplicationSupportDirectory()).path, 'asr-model'),
    );
    if (await Future.wait(
      _modelAssets.map((name) async => File(p.join(root.path, name)).exists()),
    ).then((exists) => exists.every((it) => it))) {
      return root.path;
    }
    await root.create(recursive: true);
    for (final name in _modelAssets) {
      final bytes = await rootBundle.load('assets/asr/$name');
      await File(p.join(root.path, name)).writeAsBytes(
        bytes.buffer.asUint8List(bytes.offsetInBytes, bytes.lengthInBytes),
        flush: true,
      );
    }
    return root.path;
  }
}

Future<void> _recognitionWorker(List<Object> args) async {
  final parent = args[0] as SendPort;
  final commands = ReceivePort();
  sherpa.OnlineRecognizer? recognizer;
  sherpa.OnlineStream? stream;
  var lastText = '';
  try {
    sherpa.initBindings();
    recognizer = _createRecognizer(args[1] as String);
    stream = recognizer.createStream();
    parent.send({'type': 'ready', 'port': commands.sendPort});
    await for (final message in commands) {
      if (message == 'stop') break;
      if (message is! Uint8List || message.isEmpty) continue;
      final samples = _toSamples(message);
      _boostChunk(samples);
      stream.acceptWaveform(samples: samples, sampleRate: 16000);
      while (recognizer.isReady(stream)) {
        recognizer.decode(stream);
      }
      final text = recognizer.getResult(stream).text.trim();
      if (text.isNotEmpty && text != lastText) {
        lastText = text;
        parent.send({'type': 'partial', 'text': text});
      }
    }
  } catch (error) {
    parent.send({'type': 'error', 'message': '$error'});
  } finally {
    commands.close();
    stream?.free();
    recognizer?.free();
    parent.send({'type': 'stopped'});
  }
}

sherpa.OnlineRecognizer _createRecognizer(String modelDir) {
  return sherpa.OnlineRecognizer(
    sherpa.OnlineRecognizerConfig(
      model: sherpa.OnlineModelConfig(
        transducer: sherpa.OnlineTransducerModelConfig(
          encoder: p.join(modelDir, 'encoder.int8.onnx'),
          decoder: p.join(modelDir, 'decoder.onnx'),
          joiner: p.join(modelDir, 'joiner.int8.onnx'),
        ),
        tokens: p.join(modelDir, 'tokens.txt'),
        numThreads: 2,
        debug: false,
        modelType: 'zipformer2',
        modelingUnit: 'cjkchar',
      ),
      enableEndpoint: false,
    ),
  );
}

Float32List _toSamples(Uint8List pcm) {
  final count = pcm.lengthInBytes ~/ 2;
  final bytes = ByteData.sublistView(pcm);
  final samples = Float32List(count);
  for (var i = 0; i < count; i++) {
    samples[i] = bytes.getInt16(i * 2, Endian.little) / 32768.0;
  }
  return samples;
}

void _boostChunk(Float32List samples) {
  var power = 0.0;
  var active = 0;
  var peak = 0.0;
  for (final sample in samples) {
    final magnitude = sample.abs();
    if (magnitude > 0.015) {
      power += sample * sample;
      active++;
    }
    if (magnitude > peak) peak = magnitude;
  }
  if (active == 0 || peak == 0) return;
  final rms = math.sqrt(power / active);
  final gain = math.min(8.0, math.min(0.12 / rms, 0.95 / peak)).toDouble();
  for (var i = 0; i < samples.length; i++) {
    samples[i] *= gain;
  }
}

String _recognize(Uint8List pcm, String modelDir) {
  sherpa.initBindings();
  final recognizer = _createRecognizer(modelDir);
  final stream = recognizer.createStream();
  try {
    final samples = _toSamples(pcm);
    var power = 0.0;
    var activeSamples = 0;
    var peak = 0.0;
    for (final sample in samples) {
      final magnitude = sample.abs();
      if (magnitude > 0.015) {
        power += sample * sample;
        activeSamples++;
      }
      if (magnitude > peak) peak = magnitude;
    }
    if (activeSamples > 0 && peak > 0) {
      final rms = math.sqrt(power / activeSamples);
      final gain = math.min(10.0, math.min(0.15 / rms, 0.95 / peak)).toDouble();
      for (var i = 0; i < samples.length; i++) {
        samples[i] *= gain;
      }
    }
    stream.acceptWaveform(samples: samples, sampleRate: 16000);
    stream.inputFinished();
    while (recognizer.isReady(stream)) {
      recognizer.decode(stream);
    }
    return recognizer.getResult(stream).text.trim();
  } finally {
    stream.free();
    recognizer.free();
  }
}
