import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

const renditions = [
  { name: '1080p', width: 1920, height: 1080, bitrate: '5000k', buffer: '10000k' },
  { name: '720p', width: 1280, height: 720, bitrate: '2800k', buffer: '5600k' },
  { name: '480p', width: 854, height: 480, bitrate: '1400k', buffer: '2800k' },
];

function ffmpegPath(...segments) {
  return join(...segments).replaceAll('\\', '/');
}

export function buildHlsTranscodeArguments({ inputUrl, outputDirectory, dronePath, hasAudio }) {
  const filters = [
    '[0:v]split=3[v1080in][v720in][v480in]',
    ...renditions.map(({ name, width, height }) =>
      `[v${name.slice(0, -1)}in]scale=w='min(${width},iw)':h='min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2[v${name.slice(0, -1)}]`),
  ].join(';');
  const args = [
    '-hide_banner', '-loglevel', 'warning', '-nostdin',
    '-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0',
    '-rtmp_live', 'live', '-i', inputUrl,
    '-filter_complex', filters,
  ];

  for (const [index, rendition] of renditions.entries()) {
    const filterLabel = rendition.name.slice(0, -1);
    args.push('-map', `[v${filterLabel}]`);
    if (hasAudio) args.push('-map', '0:a:0?');
    args.push(
      `-c:v:${index}`, 'libx264',
      `-preset:v:${index}`, 'veryfast',
      `-tune:v:${index}`, 'zerolatency',
      `-threads:v:${index}`, '2',
      `-b:v:${index}`, rendition.bitrate,
      `-maxrate:v:${index}`, rendition.bitrate,
      `-bufsize:v:${index}`, rendition.buffer,
      `-g:v:${index}`, '30',
      `-keyint_min:v:${index}`, '30',
      `-sc_threshold:v:${index}`, '0',
    );
    if (hasAudio) args.push(`-c:a:${index}`, 'aac', `-b:a:${index}`, '128k');
  }

  const streamMap = renditions.map((rendition, index) =>
    `v:${index}${hasAudio ? `,a:${index}` : ''},name:${rendition.name}`).join(' ');
  args.push(
    '-force_key_frames', 'expr:gte(t,n_forced*1)',
    '-var_stream_map', streamMap,
    '-master_pl_name', 'index.m3u8',
    '-hls_time', '1',
    '-hls_list_size', '6',
    '-hls_delete_threshold', '2',
    '-hls_flags', 'delete_segments+append_list+independent_segments+program_date_time',
    '-hls_segment_filename', ffmpegPath(outputDirectory, dronePath, '%v', 'segment_%06d.ts'),
    '-f', 'hls',
    ffmpegPath(outputDirectory, dronePath, '%v', 'index.m3u8'),
  );
  return args;
}

export function createHlsTranscoder({
  executable = 'ffmpeg',
  rtmpOrigin = 'rtmp://127.0.0.1:1935',
  username,
  password,
  outputDirectory,
  maxStreams = 0,
}) {
  const cacheDirectory = resolve(outputDirectory);
  const running = new Map();
  const retryAfter = new Map();

  function outputPath(dronePath, segments) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(dronePath)
      || !Array.isArray(segments)
      || !segments.length
      || !segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== '.' && segment !== '..')) {
      return null;
    }
    if (!['.m3u8', '.ts'].includes(extname(segments.at(-1)))) return null;
    const fullPath = resolve(cacheDirectory, dronePath, ...segments);
    return fullPath.startsWith(`${cacheDirectory}${sep}`) ? fullPath : null;
  }

  function inputUrl(dronePath) {
    const url = new URL(`${rtmpOrigin.replace(/\/+$/, '')}/${encodeURIComponent(dronePath)}`);
    url.username = username;
    url.password = password;
    return url.toString();
  }

  function isRunning(dronePath) {
    const record = running.get(dronePath);
    return Boolean(record && record.child.exitCode === null && record.child.signalCode === null);
  }

  async function cleanup(dronePath, record) {
    if (!record.cleanupPromise) {
      record.cleanupPromise = (async () => {
        try {
          await rm(record.directory, { recursive: true, force: true });
        } catch (error) {
          console.error(`Não foi possível limpar as variantes HLS de ${dronePath}:`, error.message);
        }
        if (running.get(dronePath) === record) running.delete(dronePath);
      })();
    }
    await record.cleanupPromise;
  }

  async function start(dronePath, hasAudio) {
    const directory = resolve(cacheDirectory, dronePath);
    if (!directory.startsWith(`${cacheDirectory}${sep}`)) throw new Error('Caminho HLS inválido.');
    await rm(directory, { recursive: true, force: true });
    for (const rendition of renditions) {
      await mkdir(join(directory, rendition.name), { recursive: true });
    }

    const child = spawn(executable, buildHlsTranscodeArguments({
      inputUrl: inputUrl(dronePath),
      outputDirectory: cacheDirectory,
      dronePath,
      hasAudio,
    }), {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const record = { child, directory, stderr: '', cleanupPromise: null };
    running.set(dronePath, record);
    child.stderr?.on('data', (chunk) => {
      record.stderr = `${record.stderr}${chunk}`.slice(-4000);
    });
    child.once('error', (error) => {
      retryAfter.set(dronePath, Date.now() + 30_000);
      console.error(`Não foi possível iniciar FFmpeg para ${dronePath}:`, error.message);
      void cleanup(dronePath, record);
    });
    child.once('exit', (code) => {
      if (code !== 0) {
        retryAfter.set(dronePath, Date.now() + 30_000);
        const details = record.stderr.trim().replace(/(rtmps?:\/\/)[^/\s]+@/gi, '$1[credenciais ocultas]@');
        console.error(`FFmpeg encerrou para ${dronePath} (${code ?? 'sem código'}): ${details || 'sem detalhes'}`);
      }
      void cleanup(dronePath, record);
    });
  }

  async function stop(dronePath) {
    const record = running.get(dronePath);
    if (!record) return;
    if (record.child.exitCode === null && record.child.signalCode === null) {
      record.child.kill();
      await waitForExit(record.child, 2000);
      if (record.child.exitCode === null && record.child.signalCode === null) {
        record.child.kill();
        await waitForExit(record.child, 2000);
      }
    }
    await cleanup(dronePath, record);
  }

  function waitForExit(child, timeoutMs) {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolveExit) => {
      const onExit = () => {
        clearTimeout(timer);
        resolveExit();
      };
      const timer = setTimeout(() => {
        child.removeListener('exit', onExit);
        resolveExit();
      }, timeoutMs);
      child.once('exit', onExit);
    });
  }

  async function sync(activePaths) {
    const active = new Map(activePaths.map(({ path, hasAudio }) => [path, hasAudio]));
    for (const dronePath of running.keys()) {
      if (!active.has(dronePath)) await stop(dronePath);
    }

    const availableSlots = maxStreams > 0 ? Math.max(0, maxStreams - running.size) : Infinity;
    let started = 0;
    for (const [dronePath, hasAudio] of active) {
      if (running.has(dronePath) || (retryAfter.get(dronePath) || 0) > Date.now()) continue;
      if (started >= availableSlots) break;
      try {
        await start(dronePath, hasAudio);
        retryAfter.delete(dronePath);
      } catch (error) {
        retryAfter.set(dronePath, Date.now() + 30_000);
        console.error(`Não foi possível preparar variantes HLS para ${dronePath}:`, error.message);
      }
      started += 1;
    }
  }

  async function stopAll() {
    for (const dronePath of running.keys()) await stop(dronePath);
  }

  return {
    assetPath: outputPath,
    isRunning,
    stopAll,
    sync,
  };
}
