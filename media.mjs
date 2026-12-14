import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import installer from '@ffmpeg-installer/ffmpeg';
import { publishFile } from './storage.mjs';

const exec = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH || installer.path;
const formats = {
  'image/jpeg': ['jpg', 'image2'], 'image/png': ['png', 'image2'], 'image/webp': ['webp', 'image2'],
  'video/mp4': ['mp4', 'mov'], 'video/quicktime': ['mov', 'mov'],
  'video/webm': ['webm', 'matroska'], 'audio/webm': ['webm', 'matroska'],
  'audio/mpeg': ['mp3', 'mp3'], 'audio/mp4': ['m4a', 'mov'],
  'audio/wav': ['wav', 'wav'], 'audio/x-wav': ['wav', 'wav'],
};
const canvas = (hd = false) => {
  const [width, height] = hd ? [1920, 1080] : [1280, 720];
  return `fps=25,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
};
const portrait = 'scale=1280:1280:force_original_aspect_ratio=decrease,setsar=1';
const profile = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-threads', '2',
  '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-movflags', '+faststart'];

let mediaQueue = Promise.resolve();
let activeProcess;

export function stopMedia() {
  activeProcess?.kill();
}

function run(dir, args, level = 'error') {
  const task = mediaQueue.then(async () => {
    const process = exec(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-loglevel', level, '-nostats',
      '-max_alloc', String(128 * 1024 * 1024), '-filter_threads', '1', '-filter_complex_threads', '1', ...args], {
      cwd: dir, timeout: 60_000, maxBuffer: 256 * 1024, windowsHide: true,
    });
    activeProcess = process.child;
    if (activeProcess.pid) {
      try { setPriority(activeProcess.pid, constants.priority.PRIORITY_BELOW_NORMAL); }
      catch { /* The process can exit before its priority is set. */ }
    }
    try { return await process; }
    finally { activeProcess = undefined; }
  });
  mediaQueue = task.catch(() => {});
  return task;
}

async function encode(dir, dest, args) {
  const tmp = randomUUID() + '-' + dest;
  try {
    await run(dir, [...args, tmp]);
    await publishFile(join(dir, tmp), join(dir, dest));
  } finally {
    await rm(join(dir, tmp), { force: true });
  }
}

export function mediaKind(type) {
  return Object.hasOwn(formats, type) ? type.split('/')[0] : undefined;
}

export const extensionFor = type => formats[type][0];

function inputFile(name, type, start = 0) {
  const format = formats[type][1];
  return ['-protocol_whitelist', 'file', '-threads', '1', '-probesize', '5000000', '-analyzeduration', '3000000',
    '-f', format, ...(format === 'image2' ? ['-pattern_type', 'none'] : []),
    ...(start ? ['-ss', String(start)] : []), '-i', name];
}

async function inspect(dir, input, kind) {
  const track = kind === 'audio' ? 'a' : 'v';
  const { stderr } = await run(dir, [...input, '-map', `0:${track}:0`, '-c', 'copy',
    `-frames:${track}`, '1', '-f', 'null', '-'], 'info');
  const inputs = stderr.split('Output #')[0];
  if (track === 'v') {
    const line = inputs.split('\n').find(line => line.includes('Video:')) ?? '';
    const size = line.match(/\b(\d{2,6})x(\d{2,6})(?=[,\s\[]|$)/);
    if (!size) throw new Error('Не удалось определить размер кадра.');
    const width = Number(size[1]);
    const height = Number(size[2]);
    const [maxSide, maxPixels] = kind === 'image' ? [8000, 26_000_000] : [4096, 9_000_000];
    if (Math.max(width, height) > maxSide || width * height > maxPixels) {
      throw new Error(kind === 'image' ? 'Фото превышает 26 мегапикселей.' : 'Импортируйте видео в разрешении до 4K.');
    }
  }
  const match = /Duration: (\d+):(\d+):([\d.]+)/.exec(inputs);
  return {
    seconds: match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : undefined,
    hasAudio: /Stream #[^\r\n]+Audio:/.test(inputs),
  };
}

export async function saveImage(dir, source, type, name) {
  const input = inputFile(source, type);
  await inspect(dir, input, 'image');
  await encode(dir, name, [...input, '-map', '0:v:0', '-vf', portrait, '-frames:v', '1', '-q:v', '3', '-threads', '1']);
}

export async function saveEventStill(dir, source) {
  const name = 'college-reference.jpg';
  await encode(dir, name, [...inputFile(source, 'video/mp4'), '-map', '0:v:0',
    '-vf', portrait, '-frames:v', '1', '-q:v', '3', '-threads', '1']);
  return join(dir, name);
}

export async function interviewAudio(dir, seconds) {
  const name = `${randomUUID()}-interview.mp3`;
  const path = join(dir, name);
  try {
    await run(dir, [...inputFile('interview.mp4', 'video/mp4'), '-map', '0:a:0', '-vn', '-t', String(seconds),
      '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', name]);
    return 'data:audio/mpeg;base64,' + await readFile(path, 'base64');
  } finally {
    await rm(path, { force: true });
  }
}

export async function saveReferenceVideo(dir, source, type, name) {
  const input = inputFile(source, type);
  await inspect(dir, input, 'video');
  const temp = randomUUID() + '.mp4';
  try {
    await encode(dir, temp, [...input, '-map', '0:v:0', '-an', '-t', '6', '-vf', canvas(), ...profile]);
    const { seconds } = await inspect(dir, inputFile(temp, 'video/mp4'), 'video');
    if (!(seconds >= 2)) throw new Error('Видеореференс должен длиться не менее двух секунд.');
    await publishFile(join(dir, temp), join(dir, name));
  } finally {
    await rm(join(dir, temp), { force: true });
  }
}

async function audible(dir, input, length, threshold) {
  const { stderr } = await run(dir, [...input, '-map', '0:a:0', '-vn', '-t', String(length),
    '-af', 'volumedetect', '-f', 'null', '-'], 'info');
  return Number(stderr.match(/max_volume:\s*(-?[\d.]+)/)?.[1] ?? -Infinity) >= threshold;
}

export async function saveInterview(dir, source, type, start, maxSeconds = 30) {
  const temp = randomUUID() + '.mp4';
  const soundtrack = randomUUID() + '.wav';
  const audio = type.startsWith('audio/');
  const info = await inspect(dir, inputFile(source, type), audio ? 'audio' : 'video');
  if (!info.hasAudio) throw new Error('В файле интервью нет звуковой дорожки.');
  if (info.seconds != null && info.seconds - start < 2) {
    throw new Error('После указанной отметки должно оставаться не менее двух секунд интервью.');
  }
  const input = inputFile(source, type, start);
  const quietError = 'В интервью не слышно звука. Проверьте микрофон или выберите другой файл.';
  try {
    if (audio) {
      await encode(dir, soundtrack, [...input, '-t', String(maxSeconds), '-map', '0:a:0', '-c:a', 'pcm_s16le']);
      const sound = inputFile(soundtrack, 'audio/wav');
      const { seconds } = await inspect(dir, sound, 'audio');
      if (!(seconds >= 2)) throw new Error('Для интервью нужно не менее двух секунд записи.');
      if (!await audible(dir, sound, maxSeconds, -50)) throw new Error(quietError);
      await encode(dir, temp, ['-loop', '1', '-framerate', '25', '-threads', '1', '-i', 'portrait.jpg', ...sound,
        '-map', '0:v:0', '-map', '1:a:0', '-vf', canvas(), '-t', String(seconds), ...profile]);
    } else {
      await encode(dir, temp, [...input, '-map', '0:v:0', '-map', '0:a:0',
        '-vf', canvas(), '-t', String(maxSeconds), ...profile]);
      if (!await audible(dir, inputFile(temp, 'video/mp4'), maxSeconds, -50)) throw new Error(quietError);
    }
    const { seconds } = await inspect(dir, inputFile(temp, 'video/mp4'), 'video');
    if (!(seconds >= 2)) throw new Error('Для интервью нужно не менее двух секунд записи.');
    await publishFile(join(dir, temp), join(dir, 'interview.mp4'));
    return { seconds, portraitAsVideo: audio };
  } finally {
    await rm(join(dir, temp), { force: true });
    await rm(join(dir, soundtrack), { force: true });
  }
}

export class SceneMediaError extends Error {}

export async function sceneClip(dir, source, target, { hd, seconds }) {
  const input = inputFile(source, 'video/mp4');
  const info = await inspect(dir, input, 'video');
  const length = Math.min(info.seconds ?? seconds, seconds);
  if (length < 2) throw new SceneMediaError('Генератор вернул слишком короткую сцену.');
  if (hd && (!info.hasAudio || !await audible(dir, input, length, -60))) {
    throw new SceneMediaError('Генератор вернул сцену без слышимого звука.');
  }
  const silence = info.hasAudio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'];
  await encode(dir, target, [...input, ...silence, '-map', '0:v:0', '-map', info.hasAudio ? '0:a:0' : '1:a:0',
    '-vf', canvas(hd), '-af', 'apad', '-t', String(length), ...profile]);
}

export async function combine(dir, hd, future = false) {
  const interview = hd ? 'interview-film.mp4' : 'interview.mp4';
  const firstScene = future ? 'scene-1-titled.mp4' : 'scene-1.mp4';
  const titleFont = 'title-font.ttf';
  const titleText = 'title-text.txt';
  try {
    if (hd) await encode(dir, interview, [...inputFile('interview.mp4', 'video/mp4'),
      '-map', '0:v:0', '-map', '0:a:0', '-vf', canvas(true), '-t', '30', ...profile]);
    if (future) {
      await copyFile(new URL('./public/figma/jost.ttf', import.meta.url), join(dir, titleFont));
      await writeFile(join(dir, titleText), 'Три года спустя');
      const title = `drawtext=fontfile=${titleFont}:textfile=${titleText}:fontsize=h/15:fontcolor=white:` +
        "box=1:boxcolor=black@0.72:boxborderw=18:x=(w-tw)/2:y=h*0.78:enable='lt(t,2)'";
      await encode(dir, firstScene, [...inputFile('scene-1.mp4', 'video/mp4'), '-map', '0:v:0',
        '-map', '0:a:0', '-vf', title, ...profile, '-c:a', 'copy']);
    }
    await writeFile(join(dir, 'cuts.txt'), `file '${interview}'\nfile '${firstScene}'\nfile 'scene-2.mp4'\n`);
    await encode(dir, 'film.mp4', ['-f', 'concat', '-safe', '1', '-i', 'cuts.txt',
      '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart']);
  } finally {
    if (hd) await rm(join(dir, interview), { force: true });
    if (future) {
      await rm(join(dir, firstScene), { force: true });
      await rm(join(dir, titleFont), { force: true });
      await rm(join(dir, titleText), { force: true });
    }
  }
}
