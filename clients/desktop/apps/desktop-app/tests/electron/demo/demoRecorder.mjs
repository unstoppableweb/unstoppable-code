import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { evenPixels, expandFrameTimeline } from './demoMath.mjs';

const require = createRequire(import.meta.url);

export function resolveDemoFfmpeg(env = process.env) {
  const override = env.CANOPY_DEMO_FFMPEG?.trim();
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`CANOPY_DEMO_FFMPEG does not exist: ${override}`);
    }
    return override;
  }
  const { registry } = require('playwright-core/lib/coreBundle').registry;
  const executable = registry.findExecutable('ffmpeg');
  const ffmpegPath = executable?.executablePath();
  if (!ffmpegPath || !existsSync(ffmpegPath)) {
    throw new Error(
      "Playwright's ffmpeg is not installed. Run `npx playwright install ffmpeg` " +
        'or set CANOPY_DEMO_FFMPEG to an ffmpeg binary.',
    );
  }
  return ffmpegPath;
}

export function demoColorMode(env = process.env) {
  return env.CANOPY_E2E_CAPTURE_COLOR_MODE === 'dark' ? 'dark' : 'light';
}

const VIBRANCY_BACKDROP = Object.freeze({
  light: { r: 232, g: 232, b: 232 },
  dark: { r: 36, g: 36, b: 38 },
});

export async function startDemoRecording(page, options) {
  const fps = options.fps ?? 30;
  const jpegQuality = options.jpegQuality ?? 95;
  const colorMode = demoColorMode();
  const baseName = `${options.name}-${colorMode}`;
  await mkdir(options.dir, { recursive: true });
  await rm(path.join(options.dir, `${baseName}-steps`), {
    recursive: true,
    force: true,
  });
  await mkdir(path.join(options.dir, `${baseName}-steps`));

  const session = await page.context().newCDPSession(page);
  const viewport = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
  }));
  const scale = options.scale ?? 2;
  if (scale !== viewport.devicePixelRatio) {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: scale,
      mobile: false,
    });
  }
  const backdrop = VIBRANCY_BACKDROP[colorMode];
  await page.evaluate(
    ({ id, color }) => {
      if (document.getElementById(id)) return;
      const style = document.createElement('style');
      style.id = id;
      style.textContent = `html { background-color: ${color} !important; }`;
      document.head.appendChild(style);
    },
    {
      id: '__canopy-demo-backdrop',
      color: `rgb(${backdrop.r}, ${backdrop.g}, ${backdrop.b})`,
    },
  );
  const width = evenPixels(viewport.width * scale);
  const height = evenPixels(viewport.height * scale);

  const frameDir = await mkdtemp(path.join(os.tmpdir(), 'canopy-demo-frames-'));
  const frames = [];
  const pendingWrites = [];
  const events = [];
  let stillIndex = 0;
  let stopped = false;

  session.on('Page.screencastFrame', (frame) => {
    session
      .send('Page.screencastFrameAck', { sessionId: frame.sessionId })
      .catch(() => {});
    if (stopped) return;
    const framePath = path.join(
      frameDir,
      `${String(frames.length).padStart(6, '0')}.jpg`,
    );
    frames.push({
      frame: framePath,
      timestamp: frame.metadata.timestamp ?? Date.now() / 1000,
    });
    pendingWrites.push(writeFile(framePath, frame.data, 'base64'));
  });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const startSeconds = Date.now() / 1000;
  await session.send('Page.startScreencast', {
    format: 'jpeg',
    quality: jpegQuality,
    maxWidth: width,
    maxHeight: height,
    everyNthFrame: 1,
  });

  const elapsedMs = () => Math.round(Date.now() - startSeconds * 1000);

  return {
    colorMode,
    mark(event) {
      events.push({ atMs: elapsedMs(), ...event });
    },

    async still(label) {
      if (stopped) throw new Error('Demo recording already stopped');
      stillIndex += 1;
      const slug = label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48);
      const relative = path.posix.join(
        `${baseName}-steps`,
        `${String(stillIndex).padStart(2, '0')}-${slug || 'step'}.jpg`,
      );
      const stillPath = path.join(options.dir, relative);
      await mkdir(path.dirname(stillPath), { recursive: true });
      const { data } = await session.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 92,
      });
      await writeFile(stillPath, data, 'base64');
      events.push({ atMs: elapsedMs(), type: 'step', label, still: relative });
    },

    async stop() {
      if (stopped) throw new Error('Demo recording already stopped');
      stopped = true;
      const endSeconds = Date.now() / 1000;
      await session.send('Page.stopScreencast').catch(() => {});
      await session.detach().catch(() => {});
      await Promise.all(pendingWrites);
      const videoPath = path.join(options.dir, `${baseName}.webm`);
      const timelinePath = path.join(options.dir, `${baseName}.timeline.json`);
      try {
        if (frames.length === 0) {
          throw new Error('Demo recording captured no frames');
        }
        const sequence = expandFrameTimeline(frames, {
          startSeconds,
          endSeconds,
          fps,
        });
        const ffmpegPath = resolveDemoFfmpeg();
        await encodeWebm({
          ffmpegPath,
          sequence,
          outputPath: videoPath,
          width,
          height,
          fps,
          crf: options.crf ?? 6,
          bitrate: options.bitrate ?? '24M',
        });
        const frameCount = sequence.reduce(
          (total, entry) => total + entry.repeat,
          0,
        );
        const durationMs = Math.round((frameCount / fps) * 1000);
        await writeFile(
          timelinePath,
          `${JSON.stringify(
            {
              name: options.name,
              colorMode,
              video: path.basename(videoPath),
              width,
              height,
              scale,
              fps,
              durationMs,
              capturedFrames: frames.length,
              encoder: path.basename(ffmpegPath),
              events,
            },
            null,
            2,
          )}\n`,
        );
        return { videoPath, timelinePath, durationMs, frameCount };
      } finally {
        await rm(frameDir, { recursive: true, force: true });
      }
    },
  };
}

async function encodeWebm({
  ffmpegPath,
  sequence,
  outputPath,
  width,
  height,
  fps,
  crf,
  bitrate,
}) {
  const filter =
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p`;
  const args = [
    '-loglevel',
    'error',
    '-f',
    'image2pipe',
    '-framerate',
    String(fps),
    '-c:v',
    'mjpeg',
    '-i',
    'pipe:0',
    '-an',
    '-vf',
    filter,
    '-c:v',
    'libvpx',
    '-crf',
    String(crf),
    '-b:v',
    bitrate,
    '-qmin',
    '0',
    '-qmax',
    '32',
    '-deadline',
    'good',
    '-cpu-used',
    '2',
    '-threads',
    String(Math.max(1, Math.min(8, os.availableParallelism()))),
    '-r',
    String(fps),
    '-y',
    outputPath,
  ];
  const child = spawn(ffmpegPath, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  child.stdin.on('error', () => {});
  const write = async (buffer) => {
    if (!child.stdin.write(buffer)) await once(child.stdin, 'drain');
  };
  try {
    for (const { frame, repeat } of sequence) {
      const buffer = await readFile(frame);
      for (let count = 0; count < repeat; count += 1) await write(buffer);
    }
  } finally {
    child.stdin.end();
  }
  const { code, signal } = await exited;
  if (code !== 0) {
    throw new Error(
      `ffmpeg failed (${signal ?? `exit ${code}`}) encoding ${outputPath}: ${stderr.trim()}`,
    );
  }
}
