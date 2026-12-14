import { fal } from '@fal-ai/client';
import { createWriteStream, openAsBlob } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { publishFile } from './storage.mjs';

const key = process.env.FAL_KEY?.trim();
const queue = 'https://queue.fal.run';
export const currentModel = 'alibaba/wan-3.0/reference-to-video';
export const transcriptionModel = 'fal-ai/wizper';
const legacyModel = 'fal-ai/vidu/q2/reference-to-video/pro';
export const sceneSeconds = 5;
export const available = Boolean(key);
if (key) fal.config({
  credentials: key,
  fetch: (url, options) => {
    const timeout = AbortSignal.timeout(45_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    return fetch(url, { ...options, signal });
  },
});

export function modelFor(visit) {
  return visit.generator || (visit.goal ? legacyModel : currentModel);
}

export class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function apiError(status, body, step, errorType) {
  const reason = typeof body?.detail === 'string' ? body.detail : '';
  const type = errorType || body?.error_type || body?.type || body?.detail?.[0]?.type;
  let message = `fal.ai вернул HTTP ${status}.`;
  if (status === 401) message = 'fal.ai отклонил FAL_KEY. Проверьте ключ в .env и перезапустите киоск.';
  if (status === 403) message = 'fal.ai запретил доступ. Проверьте права ключа и состояние аккаунта.';
  if (status === 402 || (status === 403 && /exhausted balance|insufficient (balance|credits|funds)|top[ _-]+up/i.test(`${type} ${reason}`))) {
    message = 'fal.ai сообщает о недостатке средств. Пополните баланс аккаунта этого ключа и продолжите обработку.';
  }
  if (status === 429) message = 'Достигнут лимит запросов fal.ai. Подождите и продолжите обработку.';
  if (status === 404) {
    message = {
      submit: 'fal.ai не нашёл модель. Проверьте доступность Wan 3.0.',
      transcribe: 'fal.ai не нашёл модель Wizper. Цели можно ввести вручную.',
      status: 'fal.ai не нашёл задание. Сверьте ID и аккаунт, в котором оно было создано.',
      result: 'fal.ai больше не выдаёт результат завершённого задания. Проверьте историю запросов перед повтором сцены.',
    }[step] ?? message;
  }
  if (status === 422 || (status === 400 && step === 'submit')) {
    message = type === 'content_policy_violation'
      ? 'fal.ai отклонил сцену при проверке контента. Проверьте описание и референсы.'
      : 'fal.ai отклонил параметры сцены. Проверьте описание и форматы референсов.';
  }
  if ([400, 422].includes(status) && step === 'transcribe') {
    message = 'fal.ai отклонил звук интервью. Запишите интервью заново или введите цели вручную.';
  }
  if (status === 499) message = 'fal.ai отменил задание.';
  if (status >= 500) message = `fal.ai временно недоступен (HTTP ${status}).`;
  return new ProviderError(message, status);
}

const unknownSubmission = () => new ProviderError('Отправка не подтверждена. Сверьте очередь fal.ai и привяжите ID, если запрос был принят.', 502);
export const submissionRejected = error => [400, 401, 402, 403, 404, 422, 429].includes(error.status);

async function request(url, step, input) {
  if (!available) throw new ProviderError('Добавьте FAL_KEY в .env и перезапустите киоск.', 503);
  const options = {
    method: input ? 'POST' : 'GET', redirect: 'error',
    headers: {
      Authorization: 'Key ' + key,
      ...(input && {
        'Content-Type': 'application/json', 'X-Fal-No-Retry': '1', 'X-Fal-Store-IO': '0',
        'X-App-Fal-Disable-Fallback': 'true',
        'X-Fal-Object-Lifecycle-Preference': '{"expiration_duration_seconds":86400}',
      }),
    },
    body: input ? JSON.stringify(input) : undefined,
  };
  for (let attempt = 0; ; attempt++) {
    let response;
    let data;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(25_000) });
      data = await response.json();
    } catch {
      if (!response || response.ok) {
        if (input) throw unknownSubmission();
        if (attempt === 2) throw new ProviderError('Не удалось получить ответ от fal.ai. Проверьте соединение и повторите проверку.', 502);
        await delay(500 * (attempt + 1));
        continue;
      }
    }
    if (response.ok) return data;
    const { status, headers } = response;
    const retryAfter = headers.get('retry-after');
    const retryMs = retryAfter && (Number.isFinite(Number(retryAfter))
      ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now());
    if (!input && attempt < 2 && !(retryMs > 5000) &&
        (status === 408 || status === 429 || status >= 500 || (step === 'result' && [400, 404].includes(status)))) {
      await delay(Math.max(500 * (attempt + 1), retryMs || 0));
      continue;
    }
    const error = apiError(status, data, step, headers.get('x-fal-error-type'));
    if (input && !submissionRejected(error)) throw unknownSubmission();
    throw error;
  }
}

const jpeg = async file => 'data:image/jpeg;base64,' + await readFile(file, 'base64');

export async function makeInput(model, person, prompt, references) {
  const legacy = model === legacyModel;
  const imageLabel = legacy ? '@Figure' : 'Image';
  const description = [
    `Use ${imageLabel} 1 as the lead character's identity reference. Preserve their recognizable face, apparent age and hairstyle.`,
  ];
  const images = [await jpeg(person)];
  const videos = [];
  for (const reference of references) {
    if (reference.kind === 'image') {
      images.push(await jpeg(reference.path));
      description.push(`Match the event venue, lighting and atmosphere from ${imageLabel} ${images.length}. Use the portrait to identify the lead.`);
    } else {
      const file = await openAsBlob(reference.path, { type: 'video/mp4' });
      try {
        const url = await fal.storage.upload(file, { lifecycle: { expiresIn: 86400 } });
        if (!cdnAddress(url)) throw new Error('Invalid CDN address');
        videos.push(url);
      } catch (error) {
        if (error.status) throw apiError(error.status, error.body, 'upload');
        throw new ProviderError('Не удалось загрузить видео мероприятия в fal.ai. Продолжите обработку после проверки сети.', 502);
      }
      description.push('Use Video 1 as the reference for the setting, camera motion and activities.');
    }
  }
  description.push(prompt);
  if (!legacy) description.push(
    'Create continuous natural movement with synchronized action sounds and location ambience.',
    'When dialogue is specified, use the requested words and language, with audible speech and synchronized lips.',
  );
  return {
    prompt: description.join(' '),
    reference_image_urls: images,
    ...(videos.length && { reference_video_urls: videos }),
    aspect_ratio: '16:9', enable_safety_checker: true,
    ...(legacy ? { duration: 4, resolution: '720p', bgm: false }
      : { duration: sceneSeconds, resolution: '1080p', audio: true }),
  };
}

export async function submit(model, input) {
  assertModel(model);
  const data = await request(`${queue}/${model}`, model === transcriptionModel ? 'transcribe' : 'submit', input);
  if (!validRequestId(data?.request_id)) throw unknownSubmission();
  return { id: data.request_id.toLowerCase() };
}

const validRequestId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

function assertModel(model) {
  if (![currentModel, legacyModel, transcriptionModel].includes(model)) throw new ProviderError('Модель визита не поддерживается.', 400);
}

function resultAddress(model, id) {
  assertModel(model);
  if (!validRequestId(id)) throw new ProviderError('Некорректный ID задания fal.ai.', 400);
  const ownerAndApp = model.split('/').slice(0, 2).join('/');
  return `${queue}/${ownerAndApp}/requests/${id.toLowerCase()}`;
}

export async function status(model, id) {
  const state = await request(resultAddress(model, id) + '/status', 'status');
  if (typeof state?.request_id !== 'string' || state.request_id.toLowerCase() !== id.toLowerCase()) {
    throw new ProviderError('fal.ai вернул другой ID задания.', 502);
  }
  return state;
}

export async function recover(model, id) {
  await status(model, id);
  return { id: id.toLowerCase() };
}

export async function result(model, id) {
  const data = await request(resultAddress(model, id), 'result');
  const url = data?.video?.url;
  if (!cdnAddress(url)) {
    throw new ProviderError('fal.ai не вернул доступную ссылку на видео. Сверьте результат в истории заданий.', 422);
  }
  return url;
}

export async function transcriptionResult(id) {
  const data = await request(resultAddress(transcriptionModel, id), 'result');
  return typeof data?.text === 'string' ? data.text.trim() : '';
}

export function failedCompletion(state) {
  if (state.error_type === 'client_cancelled') return apiError(499);
  if (state.error_type === 'content_policy_violation') return apiError(422, state);
  return new ProviderError('fal.ai завершил генерацию с ошибкой. Сверьте задание в истории fal.ai.', 502);
}

export async function checkPricing() {
  const url = new URL('https://api.fal.ai/v1/models/pricing');
  url.searchParams.set('endpoint_id', currentModel);
  const payload = await request(url, 'pricing');
  if (!Array.isArray(payload?.prices) || !payload.prices.some(item => item?.endpoint_id === currentModel)) {
    throw new ProviderError('В ответе fal.ai нет тарифа для настроенной модели.', 502);
  }
}

function cdnAddress(url) {
  if (typeof url !== 'string' || !URL.canParse(url)) return null;
  const address = new URL(url);
  return address.protocol === 'https:' && !address.username && !address.password && !address.port &&
    /(^|\.)fal\.media$/.test(address.hostname) ? address : null;
}

export async function download(url, destination) {
  const address = cdnAddress(url);
  if (!address) throw new ProviderError('fal.ai вернул неподдерживаемый адрес файла. Сверьте результат в истории заданий.', 422);
  const signal = AbortSignal.timeout(90_000);
  const response = await fetch(address, { redirect: 'error', signal }).catch(() => {
    throw new ProviderError('Не удалось скачать сцену с fal.ai. Продолжение использует полученный результат.', 502);
  });
  if (!response.ok) throw new ProviderError(response.status === 404 || response.status === 410
    ? 'Файл сцены больше недоступен на fal.ai. Сверьте результат в истории заданий.'
    : `Хранилище fal.ai вернуло HTTP ${response.status}. Продолжение использует полученный результат.`, response.status);
  const temp = destination + '.part';
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      done(bytes > 100 * 1024 * 1024 ? new Error('Файл сцены слишком большой.') : null, chunk);
    },
  });
  try {
    await pipeline(response.body, limit, createWriteStream(temp), { signal });
    await publishFile(temp, destination);
  } finally {
    await rm(temp, { force: true });
  }
}
