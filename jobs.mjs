import { randomUUID } from 'node:crypto';
import { access, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { interviewAudio, saveEventStill, sceneClip, combine, SceneMediaError } from './media.mjs';
import { publishFile } from './storage.mjs';
import { interviewSeconds } from './story.mjs';
import * as provider from './video-provider.mjs';

export async function saveJson(path, data) {
  const tmp = path + '.' + randomUUID() + '.part';
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2));
    await publishFile(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export const visitFile = (dir, visit) => saveJson(join(dir, 'visit.json'), visit);
const exists = path => access(path).then(() => true, () => false);

export async function transcribeInterview(dir, visit) {
  const interviewVersion = visit.interview.version;
  const uncertain = () => new provider.ProviderError('fal.ai не подтвердил отправку звука. Чтобы продолжить, введи цели вручную.', 502);
  if (!visit.transcription || visit.transcription.interviewVersion !== interviewVersion) {
    const audio = await interviewAudio(dir, interviewSeconds);
    visit.transcription = { interviewVersion };
    await visitFile(dir, visit);
    try {
      const { id } = await provider.submit(provider.transcriptionModel, { audio_url: audio, task: 'transcribe', language: null });
      visit.transcription.id = id;
    } catch (error) {
      if (!provider.submissionRejected(error)) throw uncertain();
      delete visit.transcription;
      await visitFile(dir, visit);
      throw error;
    }
    await visitFile(dir, visit);
  }

  const id = visit.transcription.id;
  if (!id) throw uncertain();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const state = await provider.status(provider.transcriptionModel, id);
    if (state.status === 'COMPLETED') {
      if (state.error || state.error_type) {
        delete visit.transcription;
        await visitFile(dir, visit);
        throw new provider.ProviderError('fal.ai не смог распознать интервью. Повтори попытку или введи цели вручную.', 502);
      }
      return provider.transcriptionResult(id);
    }
    if (!['IN_QUEUE', 'IN_PROGRESS'].includes(state.status)) {
      throw new provider.ProviderError('Не удалось получить статус распознавания интервью в fal.ai.', 502);
    }
    await delay(1500);
  }
  throw new provider.ProviderError('fal.ai ещё распознаёт интервью. Нажми «Создать мой фильм» ещё раз, чтобы продолжить.', 504);
}

async function generate(dir, visit, index, references, model) {
  const job = visit.jobs[index];
  if (job.state === 'ready') return;
  if (job.state === 'submitting') {
    throw new Error('Сервис мог принять запрос. Сверьте ID задания в fal.ai и привяжите его через панель оператора.');
  }
  if (!job.remote) {
    if (!provider.available) throw new Error('Настройте FAL_KEY и перезапустите киоск.');
    const useEvent = visit.story?.setting !== 'goals';
    let sceneReferences = useEvent && index ? references : [];
    if (useEvent && visit.story && index === 0) {
      const photo = references.find(reference => reference.kind === 'image');
      sceneReferences = [photo ?? { kind: 'image', path: await saveEventStill(dir, references[0].path) }];
    }
    const input = await provider.makeInput(model, join(dir, 'portrait.jpg'), visit.prompts[index], sceneReferences);
    job.state = 'submitting';
    job.sentAt = new Date().toISOString();
    await visitFile(dir, visit);
    try {
      job.remote = await provider.submit(model, input);
    } catch (error) {
      if (provider.submissionRejected(error)) {
        job.state = [400, 422].includes(error.status) ? 'failed' : 'pending';
        delete job.sentAt;
      }
      throw error;
    }
    job.state = 'queued';
    await visitFile(dir, visit);
  }
  const source = `source-${index + 1}.mp4`;
  if (!await exists(join(dir, source))) {
    if (!job.output) {
      const deadline = Date.now() + 10 * 60_000;
      while (!job.remoteCompletedAt) {
        const status = await provider.status(model, job.remote.id);
        if (status.status === 'COMPLETED') {
          if (status.error || status.error_type) {
            job.state = 'failed';
            throw provider.failedCompletion(status);
          }
          job.remoteCompletedAt = new Date().toISOString();
          await visitFile(dir, visit);
          break;
        }
        if (!['IN_QUEUE', 'IN_PROGRESS'].includes(status.status)) throw new Error('Неизвестный ответ очереди.');
        const state = status.status === 'IN_QUEUE' ? 'queued' : 'rendering';
        if (job.state !== state) {
          job.state = state;
          await visitFile(dir, visit);
        }
        if (Date.now() > deadline) throw new Error('Очередь ещё работает. Продолжение проверит то же задание.');
        await delay(2500);
      }
      try {
        job.output = await provider.result(model, job.remote.id);
      } catch (error) {
        if ([404, 422, 499].includes(error.status)) job.state = 'failed';
        throw error;
      }
      await visitFile(dir, visit);
    }
    try {
      await provider.download(job.output, join(dir, source));
    } catch (error) {
      if ([404, 410].includes(error.status)) job.state = 'failed';
      throw error;
    }
  }
  const hd = model === provider.currentModel;
  try {
    await sceneClip(dir, source, `scene-${index + 1}.mp4`, { hd, seconds: hd ? provider.sceneSeconds : 4 });
  } catch (error) {
    if (error instanceof SceneMediaError || error.stderr?.includes('Invalid data found')) job.state = 'failed';
    throw error;
  }
  job.state = 'ready';
  job.finishedAt = new Date().toISOString();
  await visitFile(dir, visit);
}

export async function resetFailed(dir, visit) {
  for (const [index, job] of visit.jobs.entries()) {
    if (job.state !== 'failed') continue;
    await rm(join(dir, `source-${index + 1}.mp4`), { force: true });
    visit.jobs[index] = {
      state: 'pending', history: [...(job.history ?? []), { id: job.remote?.id, sentAt: job.sentAt }],
    };
  }
}

export async function render(dir, visit, references) {
  const model = provider.modelFor(visit);
  try {
    await generate(dir, visit, 0, references, model);
    if (visit.goal === 'film') {
      await generate(dir, visit, 1, references, model);
      visit.phase = 'editing';
      await visitFile(dir, visit);
      await combine(dir, model === provider.currentModel, Boolean(visit.story));
      visit.phase = 'ready';
      visit.completedAt = new Date().toISOString();
    } else {
      visit.phase = 'draft';
    }
  } catch (error) {
    visit.phase = 'error';
    visit.error = error.stderr ? 'Не удалось обработать видео. Продолжение повторит текущий этап.' : error.message;
    console.error(`[${visit.id}] ${visit.error}`, error.stderr || '');
  }
  await visitFile(dir, visit);
}
