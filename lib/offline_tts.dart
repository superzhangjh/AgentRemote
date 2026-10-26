import 'dart:io';
import 'dart:isolate';

import 'package:archive/archive_io.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:sherpa_onnx/sherpa_onnx.dart' as sherpa;

class OfflineTtsService {
  static const _modelUrl =
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-icefall-zh-aishell3.tar.bz2';
  Future<String>? _modelFuture;

  Future<String> synthesize(String text) async {
    final modelDir = await _ensureModel();
    final output = File(
      p.join(
        (await getTemporaryDirectory()).path,
        'agentremote-tts-${DateTime.now().microsecondsSinceEpoch}.wav',
      ),
    );
    await Isolate.run(() => _synthesizeInIsolate(text, modelDir, output.path));
    return output.path;
  }

  Future<String> _ensureModel() async {
    final pending = _modelFuture;
    if (pending != null) return pending;
    final download = _downloadModel();
    _modelFuture = download;
    try {
      return await download;
    } catch (_) {
      _modelFuture = null;
      rethrow;
    }
  }

  Future<String> _downloadModel() async {
    final root = Directory(
      p.join((await getApplicationSupportDirectory()).path, 'tts-model'),
    );
    final existing = await _findModel(root);
    if (existing != null) return existing;

    await root.create(recursive: true);
    final archiveFile = File(p.join(root.path, 'model.tar.bz2'));
    final client = HttpClient();
    try {
      final request = await client.getUrl(Uri.parse(_modelUrl));
      final response = await request.close();
      if (response.statusCode != HttpStatus.ok) {
        throw HttpException('模型下载失败：HTTP ${response.statusCode}');
      }
      await response.pipe(archiveFile.openWrite());
    } finally {
      client.close();
    }

    try {
      await extractFileToDisk(archiveFile.path, root.path);
      final model = await _findModel(root);
      if (model == null) throw const FormatException('下载的 TTS 模型不完整');
      return model;
    } finally {
      if (await archiveFile.exists()) await archiveFile.delete();
    }
  }

  Future<String?> _findModel(Directory root) async {
    if (!await root.exists()) return null;
    await for (final entity in root.list(recursive: true)) {
      if (entity is File && p.basename(entity.path) == 'model.onnx') {
        final dir = Directory(p.dirname(entity.path));
        if (await File(p.join(dir.path, 'tokens.txt')).exists() &&
            await File(p.join(dir.path, 'lexicon.txt')).exists()) {
          return dir.path;
        }
      }
    }
    return null;
  }
}

void _synthesizeInIsolate(String text, String modelDir, String outputPath) {
  sherpa.initBindings();
  final tts = sherpa.OfflineTts(
    sherpa.OfflineTtsConfig(
      model: sherpa.OfflineTtsModelConfig(
        vits: sherpa.OfflineTtsVitsModelConfig(
          model: p.join(modelDir, 'model.onnx'),
          tokens: p.join(modelDir, 'tokens.txt'),
          lexicon: p.join(modelDir, 'lexicon.txt'),
          dictDir: p.join(modelDir, 'dict'),
        ),
        numThreads: 2,
        debug: false,
      ),
      ruleFsts: ['phone.fst', 'date.fst', 'number.fst']
          .map((name) => p.join(modelDir, name))
          .where((path) => File(path).existsSync())
          .join(','),
    ),
  );
  try {
    final audio = tts.generate(text: text, sid: 0);
    if (audio.samples.isEmpty) throw StateError('语音合成失败');
    if (!sherpa.writeWave(
      filename: outputPath,
      samples: audio.samples,
      sampleRate: audio.sampleRate,
    )) {
      throw StateError('无法保存合成语音');
    }
  } finally {
    tts.free();
  }
}
