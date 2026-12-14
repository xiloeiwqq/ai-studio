import express from 'express';
import QRCode from 'qrcode';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extensionFor, mediaKind, saveImage, saveInterview, saveReferenceVideo, stopMedia } from './media.mjs';
import { render, resetFailed, saveJson, transcribeInterview, visitFile } from './jobs.mjs';
import { eventFuturePrompts, futurePrompts, goalsLimit, interviewSeconds } from './story.mjs';
import * as provider from './video-provider.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const store = resolve(process.env.STUDIO_DATA || join(root, 'studio-data'));
const visits = join(store, 'visits');
const library = join(store, 'events');
const port = Number(process.env.PORT || 4173);
const deliveryHost = process.env.DELIVERY_HOST?.trim();
const deliveryPort = Number(process.env.DELIVERY_PORT || 4174);
const deliveryBase = deliveryHost && `http://${deliveryHost}:${deliveryPort}`;
if (deliveryHost && (isIP(deliveryHost) !== 4 || deliveryHost === '0.0.0.0')) {
  throw new Error('В DELIVERY_HOST укажите IPv4-адрес этого компьютера в локальной сети.');
}
const active = new Set();
let renderQueue = Promise.resolve();
let importing = false;
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const uuid = value => validId.test(value ?? '');
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const read = path => readFile(path, 'utf8').then(JSON.parse);
const dirFor = id => join(visits, id);

class ClientError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function requireValue(condition, message, status = 400) {
  if (!condition) throw new ClientError(status, message);
}

async function getVisit(id) {
  requireValue(uuid(id), 'Визит не найден.', 404);
  try { return await read(join(dirFor(id), 'visit.json')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ClientError(404, 'Визит не найден.');
    throw error;
  }
}

async function getEvent(id) {
  requireValue(uuid(id), 'Материал не найден.', 404);
  try { return await read(join(library, id + '.json')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ClientError(404, 'Материал не найден.');
    throw error;
  }
}

function canRevise(visit) {
  return visit.phase === 'error' && visit.jobs.some(job => job.state === 'failed') &&
    visit.jobs.every(job => ['failed', 'ready'].includes(job.state) || (job.state === 'pending' && !job.remote));
}

function summary(visit) {
  const { shareToken, jobs, transcription, ...rest } = visit;
  return {
    ...rest,
    legacy: provider.modelFor(visit) !== provider.currentModel,
    canRevise: canRevise(visit),
    delivery: visit.phase === 'ready' && Boolean(deliveryBase),
    jobs: jobs.map(({ state, remote, sentAt, finishedAt }) => ({ state, id: remote?.id, sentAt, finishedAt })),
  };
}

async function exclusive(id, action) {
  requireValue(!active.has(id), 'Визит уже обрабатывается.', 409);
  active.add(id);
  try { return await action(); }
  finally { active.delete(id); }
}

function launch(visit, events) {
  void exclusive(visit.id, () => {
    const next = renderQueue.then(() => render(dirFor(visit.id), visit, events));
    renderQueue = next.catch(() => {});
    return next;
  }).catch(console.error);
}

const app = express();
const origin = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (!origin.has('http://' + req.headers.host) || (req.headers.origin && !origin.has(req.headers.origin)) ||
    req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).end();
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'; form-action 'self'" });
  next();
});
app.use(express.json({ limit: '16kb' }));
const mime = req => (req.headers['content-type'] || '').split(';')[0];

function getUpload(req, kinds) {
  const type = mime(req);
  const kind = mediaKind(type);
  requireValue(kinds.includes(kind), 'Выберите файл одного из поддерживаемых форматов.', 415);
  return { type, kind };
}

async function importMedia(req, dir, type, convertInput) {
  const sizeLimit = (mediaKind(type) === 'image' ? 8 : 80) * 1024 * 1024;
  const tooLarge = mediaKind(type) === 'image' ? 'Фото превышает 8 МБ.' : 'Файл превышает 80 МБ.';
  requireValue(!(Number(req.headers['content-length']) > sizeLimit), tooLarge, 413);
  requireValue(!importing, 'Киоск уже принимает другой файл. Попробуйте через несколько секунд.', 429);
  importing = true;
  const name = `input-${randomUUID()}.${extensionFor(type)}`;
  const path = join(dir, name);
  let bytes = 0;
  const bounded = async function* () {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      requireValue(bytes <= sizeLimit, tooLarge, 413);
      yield chunk;
    }
  };
  try {
    const signal = AbortSignal.timeout(45_000);
    const stopReading = () => req.destroy();
    signal.addEventListener('abort', stopReading, { once: true });
    try {
      await pipeline(Readable.from(bounded()), createWriteStream(path, { flags: 'wx' }), { signal });
    } finally {
      signal.removeEventListener('abort', stopReading);
    }
    requireValue(bytes > 0, 'Файл пуст.');
    return await convert(() => convertInput(name));
  } catch (error) {
    if (error.name === 'AbortError' && !req.aborted) {
      throw new ClientError(408, 'Загрузка заняла слишком много времени. Повторите попытку.');
    }
    throw error;
  } finally {
    importing = false;
    await rm(path, { force: true });
  }
}

async function convert(action) {
  try { return await action(); }
  catch (error) {
    if (error.killed) throw new ClientError(422, 'Файл слишком долго обрабатывался. Выберите более короткий материал.');
    if (error.stderr) {
      console.error(error.stderr);
      throw new ClientError(422, 'Файл не удалось прочитать. Проверьте формат и попробуйте ещё раз.');
    }
    throw new ClientError(422, error.message);
  }
}

app.get('/api/config', (_req, res) => res.json({
  ai: provider.available, phone: Boolean(deliveryBase), interviewSeconds, goalsLimit,
}));
app.get('/api/events', async (_req, res) => {
  const entries = (await readdir(library)).filter(name => name.endsWith('.json'));
  const all = await Promise.all(entries.map(name => read(join(library, name))));
  res.json(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
});
app.post('/api/events', async (req, res) => {
  const { kind, type } = getUpload(req, ['image', 'video']);
  const id = randomUUID();
  const file = `${id}.${kind === 'image' ? 'jpg' : 'mp4'}`;
  await importMedia(req, library, type, name => kind === 'image' ? saveImage(library, name, type, file)
    : saveReferenceVideo(library, name, type, file));
  const event = { id, kind, file, title: text(req.query.title, 90) || (kind === 'image' ? 'Фото события' : 'Видео события'),
    createdAt: new Date().toISOString() };
  await saveJson(join(library, id + '.json'), event);
  res.status(201).json(event);
});
app.get('/api/events/:id/media', async (req, res) => res.sendFile(join(library, (await getEvent(req.params.id)).file)));

app.post('/api/visits', async (req, res) => {
  requireValue(req.body?.consent === true, 'Подтвердите согласие на обработку материалов.');
  const visit = { id: randomUUID(), phase: 'draft', createdAt: new Date().toISOString(), consent: true,
    prompts: ['', ''], references: [], jobs: [{ state: 'pending' }, { state: 'pending' }],
    generator: provider.currentModel, story: { setting: 'goals' },
    shareToken: randomBytes(24).toString('hex') };
  const dir = dirFor(visit.id);
  await mkdir(dir, { mode: 0o700 });
  await visitFile(dir, visit);
  res.status(201).json(summary(visit));
});
app.get('/api/visits/:id', async (req, res) => res.json(summary(await getVisit(req.params.id))));

app.put(['/api/visits/:id/portrait', '/api/visits/:id/interview'], async (req, res) => {
  const { id } = req.params;
  const asset = req.path.split('/').at(-1);
  const { type } = getUpload(req, asset === 'portrait' ? ['image'] : ['video', 'audio']);
  const visit = await exclusive(id, async () => {
    const visit = await getVisit(id);
    const dir = dirFor(id);
    requireValue(visit.phase === 'draft', 'Нельзя заменить материал во время обработки.', 409);
    const interviewVersion = visit.interview?.version;
    if (asset === 'portrait') {
      requireValue(visit.jobs[0].state === 'pending', 'После генерации для другого портрета начните новый визит.', 409);
      await importMedia(req, dir, type, name => saveImage(dir, name, type, 'portrait.jpg'));
      visit.portrait = randomUUID();
      if (visit.interview?.portraitAsVideo) delete visit.interview;
    } else {
      requireValue(visit.portrait, 'Сначала добавьте портрет.');
      const start = Number(req.query.start ?? 0);
      requireValue(Number.isFinite(start) && start >= 0 && start <= 7200, 'Начало фрагмента должно быть от 0 до 7200 секунд.');
      visit.interview = await importMedia(req, dir, type, name =>
        saveInterview(dir, name, type, start, visit.story ? interviewSeconds : 30));
      visit.interview.version = randomUUID();
    }
    if (visit.story?.setting === 'goals' && visit.jobs[0].state !== 'ready' && interviewVersion !== visit.interview?.version) {
      delete visit.transcription;
      delete visit.story.goals;
    }
    await visitFile(dir, visit);
    return visit;
  });
  res.json(summary(visit));
});

const files = { portrait: 'portrait.jpg', interview: 'interview.mp4', scene1: 'scene-1.mp4',
  scene2: 'scene-2.mp4', film: 'film.mp4' };
app.get('/api/visits/:id/media/:asset', async (req, res) => {
  const visit = await getVisit(req.params.id);
  const { asset } = req.params;
  const ready = { portrait: visit.portrait, interview: visit.interview,
    scene1: visit.jobs[0].state === 'ready', scene2: visit.jobs[1].state === 'ready', film: visit.phase === 'ready' };
  requireValue(Object.hasOwn(files, asset) && ready[asset], 'Файл ещё не готов.', 404);
  if (req.query.download === '1') res.attachment(files[asset]);
  res.sendFile(join(dirFor(visit.id), files[asset]));
});

async function eventReferences(ids) {
  const entries = await Promise.all(ids.map(getEvent));
  requireValue(new Set(entries.map(entry => entry.kind)).size === entries.length,
    'Можно выбрать одно фото и одно видео мероприятия.');
  return entries.map(entry => ({ ...entry, path: join(library, entry.file) }));
}

app.post('/api/visits/:id/start', async (req, res) => {
  const id = req.params.id;
  const [visit, events] = await exclusive(id, async () => {
    const visit = await getVisit(id);
    const dir = dirFor(id);
    const body = req.body ?? {};
    requireValue(visit.phase === 'draft', 'Визит уже запущен. Для сбоя используйте восстановление.', 409);
    requireValue(provider.available, 'Добавьте FAL_KEY в .env и перезапустите сервер.', 503);
    requireValue(visit.portrait && body.approved === true, 'Проверьте портрет и подтвердите отправку материалов.');
    requireValue(['first', 'film'].includes(body.goal), 'Выберите режим генерации.');
    if (visit.story) requireValue(body.goal === 'film', 'В этом визите создаётся полный ролик с интервью.');
    const goalSetting = visit.story?.setting === 'goals';
    let goals = text(body.goals, goalsLimit);
    if (goalSetting && !goals) {
      if (visit.jobs[0].state === 'ready') {
        goals = visit.story.goals;
      } else {
        requireValue(visit.interview, 'Сначала запишите интервью.');
        requireValue(body.approvedAudio === true, 'Подтвердите отправку звука интервью для распознавания.');
        goals = text(await transcribeInterview(dir, visit), goalsLimit);
        requireValue(goals, 'В записи не удалось распознать речь. Запишите интервью заново или введите цели вручную.', 422);
      }
    }
    if (visit.story) requireValue(goals, 'Коротко напишите, каких целей хотите достичь в колледже.');
    if (visit.story && visit.jobs[0].state === 'ready') {
      requireValue(goals === visit.story.goals, 'Чтобы изменить цели после генерации, начните новый визит.');
    }
    const storyPrompts = goalSetting ? futurePrompts : eventFuturePrompts;
    const prompts = visit.story ? storyPrompts(goals) : [text(body.first, 1200), text(body.second, 1200)];
    const first = visit.jobs[0].state === 'ready' ? visit.prompts[0] : prompts[0];
    const second = prompts[1];
    requireValue(first, 'Добавьте описание первой сцены.');
    let events = [];
    if (body.goal === 'film') {
      requireValue(visit.interview && second, 'Для полного фильма добавьте интервью и описание второй сцены.');
      if (!goalSetting) {
        requireValue(Array.isArray(body.references) && body.references.length >= 1 && body.references.length <= 2,
          'Выберите фото или видео мероприятия для второй сцены.');
        events = await eventReferences(body.references);
        if (visit.story && visit.jobs[0].state === 'ready') {
          requireValue(events.length === visit.references.length && events.every(event => visit.references.includes(event.id)),
            'Чтобы изменить материалы после генерации, начните новый визит.');
        }
      }
    } else {
      requireValue(visit.jobs[0].state !== 'ready', 'Первая сцена уже готова.', 409);
    }
    visit.prompts = [first, second];
    if (visit.story) visit.story.goals = goals;
    visit.references = events.map(event => event.id);
    visit.generator = provider.modelFor(visit);
    visit.goal = body.goal;
    visit.phase = 'processing';
    delete visit.error;
    await visitFile(dir, visit);
    return [visit, events];
  });
  res.status(202).json(summary(visit));
  launch(visit, events);
});

app.post('/api/visits/:id/resume', async (req, res) => {
  const id = req.params.id;
  const [visit, events] = await exclusive(id, async () => {
    const visit = await getVisit(id);
    requireValue(visit.phase === 'error', 'Этот визит не требует восстановления.', 409);
    if (req.body?.revise === true) {
      requireValue(canRevise(visit), 'Сначала восстановите незавершённое задание.', 409);
      await resetFailed(dirFor(id), visit);
      visit.phase = 'draft';
      delete visit.error;
      await visitFile(dirFor(id), visit);
      return [visit, []];
    }
    const stalled = visit.jobs.find(job => job.state === 'submitting');
    if (stalled) {
      const requestId = text(req.body?.requestId, 50).toLowerCase();
      if (requestId) {
        requireValue(uuid(requestId), 'Вставьте корректный ID задания из fal.ai.');
        requireValue(!visit.jobs.some(job => job.remote?.id === requestId), 'Этот ID уже привязан к сцене.');
        stalled.remote = await provider.recover(provider.modelFor(visit), requestId);
        stalled.state = 'queued';
      } else {
        requireValue(req.body?.notSubmitted === true, 'Привяжите ID или подтвердите, что запрос не был принят.');
        stalled.history = [...(stalled.history ?? []), { sentAt: stalled.sentAt, accepted: false }];
        stalled.state = 'pending';
        delete stalled.sentAt;
      }
    }
    if (visit.jobs.some(job => job.state === 'failed')) {
      requireValue(req.body?.retry === true, 'Подтвердите повтор неуспешной сцены.');
      await resetFailed(dirFor(id), visit);
    }
    const events = await eventReferences(visit.references);
    visit.phase = 'processing';
    delete visit.error;
    await visitFile(dirFor(id), visit);
    return [visit, events];
  });
  if (visit.phase === 'draft') return res.json(summary(visit));
  res.status(202).json(summary(visit));
  launch(visit, events);
});

app.put('/api/visits/:id/contact', async (req, res) => {
  const id = req.params.id;
  const visit = await exclusive(id, async () => {
    const visit = await getVisit(id);
    requireValue(visit.phase === 'ready', 'Контакт можно сохранить после монтажа.', 409);
    const telegram = text(req.body?.telegram, 60).replace(/^@/, '');
    requireValue(!telegram || /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(telegram), 'Укажите имя пользователя Telegram.');
    visit.telegram = telegram;
    await visitFile(dirFor(id), visit);
    return visit;
  });
  res.json(summary(visit));
});
app.get('/api/visits/:id/share', async (req, res) => {
  const visit = await getVisit(req.params.id);
  requireValue(deliveryBase && visit.phase === 'ready', 'Выдача на телефон не настроена.', 404);
  const url = `${deliveryBase}/film/${visit.id}/${visit.shareToken}`;
  res.json({ url, qr: await QRCode.toDataURL(url, { width: 220, margin: 2 }) });
});

function handleError(error, _req, res, next) {
  if (res.headersSent) return next(error);
  const expected = error instanceof ClientError || error instanceof provider.ProviderError;
  const message = expected ? error.message
    : error.status === 413 ? 'Файл превышает лимит 80 МБ.' : 'Не удалось выполнить операцию.';
  if (!expected && !error.status) console.error(error);
  res.status(error.status >= 400 && error.status < 600 ? error.status : 500).json({ error: message });
}

app.use(express.static(join(root, 'public'), { cacheControl: false, index: 'index.html' }));
app.use(handleError);

await mkdir(visits, { recursive: true, mode: 0o700 });
await mkdir(library, { recursive: true, mode: 0o700 });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stopMedia();
    process.exit(0);
  });
}
app.listen(port, '127.0.0.1', async () => {
  console.log(`ИИ-киностудия · http://127.0.0.1:${port}`);
  for (const id of (await readdir(visits)).filter(uuid)) {
    try {
      const visit = await getVisit(id);
      if (!['processing', 'editing'].includes(visit.phase)) continue;
      launch(visit, await eventReferences(visit.references));
    } catch (error) {
      console.error(`Не удалось восстановить ${id}:`, error.message);
    }
  }
});

if (deliveryBase) {
  const delivery = express();
  delivery.disable('x-powered-by');
  delivery.get('/film/:id/:token', async (req, res) => {
    const visit = await getVisit(req.params.id);
    const token = req.params.token;
    const valid = /^[a-f0-9]{48}$/.test(token) &&
      timingSafeEqual(Buffer.from(token), Buffer.from(visit.shareToken));
    requireValue(valid && visit.phase === 'ready', 'Фильм не найден.', 404);
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.download(join(dirFor(visit.id), 'film.mp4'), 'singularity-film.mp4');
  });
  delivery.use(handleError);
  delivery.listen(deliveryPort, deliveryHost, () => console.log(`Выдача MP4 · ${deliveryBase}`));
}
