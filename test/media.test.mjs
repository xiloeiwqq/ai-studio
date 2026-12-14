import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import installer from '@ffmpeg-installer/ffmpeg';
import { combine, saveInterview, sceneClip, SceneMediaError } from '../media.mjs';

const exec = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH || installer.path;
const run = (cwd, args, encoding = 'utf8') => exec(ffmpeg, ['-hide_banner', '-nostdin',
  '-v', 'error', '-xerror', '-y', ...args], { cwd, encoding, windowsHide: true });

async function fixture(dir, name, frequency) {
  const sound = frequency ? ['-f', 'lavfi', '-i', `sine=frequency=${frequency}`, '-c:a', 'aac']
    : [];
  await run(dir, ['-f', 'lavfi', '-i', 'color=blue:s=320x180:r=25', ...sound,
    '-t', '2.5', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', name]);
}

async function toneAt(dir, offset) {
  const { stdout } = await run(dir, ['-ss', String(offset), '-threads', '1', '-i', 'film.mp4',
    '-vn', '-t', '0.5', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], 'buffer');
  let crossings = 0;
  for (let i = 2; i < stdout.length; i += 2) {
    if (stdout.readInt16LE(i - 2) <= 0 && stdout.readInt16LE(i) > 0) crossings++;
  }
  assert.ok(stdout.length >= 7800, 'Expected half a second of audio');
  return crossings * 16_000 / stdout.length;
}

test('full film plays the interview and both generated soundtracks in order', { timeout: 45_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'film-audio-test-'));
  try {
    await fixture(dir, 'original.mp4', 440);
    await fixture(dir, 'first.mp4', 700);
    await fixture(dir, 'second.mp4', 990);
    await saveInterview(dir, 'original.mp4', 'video/mp4', 0);
    await sceneClip(dir, 'first.mp4', 'scene-1.mp4', { hd: true, seconds: 5 });
    await sceneClip(dir, 'second.mp4', 'scene-2.mp4', { hd: true, seconds: 5 });
    await combine(dir, true);
    await run(dir, ['-threads', '1', '-i', 'film.mp4', '-threads', '1', '-f', 'null', '-']);
    for (const [offset, expected] of [[0.5, 440], [3, 700], [5.5, 990]]) {
      const actual = await toneAt(dir, offset);
      assert.ok(Math.abs(actual - expected) < 15, `At ${offset}s expected ${expected} Hz, got ${actual} Hz`);
    }
  } finally {
    await rm(dir, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 });
  }
});

test('a silent generated clip is rejected before montage', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silent-scene-test-'));
  try {
    await fixture(dir, 'silent.mp4');
    await assert.rejects(sceneClip(dir, 'silent.mp4', 'scene-1.mp4', { hd: true, seconds: 5 }), SceneMediaError);
  } finally {
    await rm(dir, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 });
  }
});
