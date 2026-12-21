import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildHlsTranscodeArguments, createHlsTranscoder } from '../hls-transcoder.js';

function transcodeArguments(hasAudio) {
  return buildHlsTranscodeArguments({
    inputUrl: 'rtmp://viewer:password@127.0.0.1:1935/mavic3t',
    outputDirectory: 'C:\\hls-cache',
    dronePath: 'mavic3t',
    hasAudio,
  });
}

test('gera master HLS com variantes 1080p, 720p e 480p sem ampliar a origem', () => {
  const args = transcodeArguments(false);
  const streamMap = args[args.indexOf('-var_stream_map') + 1];
  const filters = args[args.indexOf('-filter_complex') + 1];

  assert.equal(streamMap, 'v:0,name:1080p v:1,name:720p v:2,name:480p');
  assert.ok(args.includes('-master_pl_name'));
  assert.ok(args.includes('index.m3u8'));
  assert.match(filters, /min\(1920,iw\)/);
  assert.match(filters, /min\(1280,iw\)/);
  assert.match(filters, /min\(854,iw\)/);
});

test('inclui áudio nas três variantes quando a origem tem trilha de áudio', () => {
  const args = transcodeArguments(true);
  const streamMap = args[args.indexOf('-var_stream_map') + 1];

  assert.equal(streamMap, 'v:0,a:0,name:1080p v:1,a:1,name:720p v:2,a:2,name:480p');
  assert.equal(args.filter((argument) => argument === '0:a:0?').length, 3);
});

test('usa o nome da variante como diretório e barras normais nos caminhos do FFmpeg', () => {
  const args = transcodeArguments(false);
  const segmentFilename = args[args.indexOf('-hls_segment_filename') + 1];

  assert.equal(segmentFilename, 'C:/hls-cache/mavic3t/%v/segment_%06d.ts');
  assert.equal(args.at(-1), 'C:/hls-cache/mavic3t/%v/index.m3u8');
  assert.ok(!args.some((argument) => argument.includes('\\')));
});

test('mantém os arquivos HLS dentro do cache e só aceita playlists ou segmentos', () => {
  const transcoder = createHlsTranscoder({ outputDirectory: 'C:\\hls-cache' });

  assert.equal(
    transcoder.assetPath('mavic3t', ['1080p', 'index.m3u8']),
    'C:\\hls-cache\\mavic3t\\1080p\\index.m3u8',
  );
  assert.equal(transcoder.assetPath('mavic3t', ['..', 'server.js']), null);
  assert.equal(transcoder.assetPath('mavic3t', ['1080p', 'private.json']), null);
});
