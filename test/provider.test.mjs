import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.FAL_KEY = 'test-key';
const provider = await import('../video-provider.mjs');
const { render } = await import('../jobs.mjs');
const { currentModel } = provider;
const id = '019a1b2c-3d4e-7f80-9a1b-2c3d4e5f6a7b';
const modelUrl = `https://queue.fal.run/${currentModel}`;
const resultUrl = `https://queue.fal.run/alibaba/wan-3.0/requests/${id}`;
const statusUrl = resultUrl + '/status';
const cdnUrl = 'https://v3b.fal.media/files/demo/scene.mp4';
const detail = 'User is locked. Reason: Exhausted balance. Top up your balance at fal.ai/dashboard/billing.';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-provider-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const portrait = join(dir, 'portrait.jpg');
  await writeFile(portrait, 'portrait fixture');
  return { dir, portrait };
}

const draft = () => ({ id: 'test-visit', generator: currentModel, goal: 'first', phase: 'processing',
  prompts: ['The character walks through campus.'], jobs: [{ state: 'pending' }, { state: 'pending' }] });
const accepted = () => Response.json({ request_id: id, status_url: null, response_url: null });

test('builds the Wan request with portrait, event photo, event video and native audio', async t => {
  const { dir, portrait } = await fixture(t);
  const photo = join(dir, 'event.jpg');
  const video = join(dir, 'event.mp4');
  await writeFile(photo, 'event fixture');
  await writeFile(video, 'video fixture');
  const uploadUrl = 'https://v3.fal.media/put';
  const upload = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const headers = new Headers(options.headers);
    if (url.pathname === '/storage/upload/initiate') {
      assert.equal(headers.get('Authorization'), 'Key test-key');
      assert.deepEqual(JSON.parse(headers.get('X-Fal-Object-Lifecycle')), { expiration_duration_seconds: 86400 });
      return Response.json({ upload_url: uploadUrl, file_url: cdnUrl });
    }
    assert.equal(url.href, uploadUrl);
    assert.equal(options.method, 'PUT');
    assert.equal(headers.get('Content-Type'), 'video/mp4');
    assert.equal(headers.has('Authorization'), false);
    return new Response(null, { status: 200 });
  });
  const input = await provider.makeInput(currentModel, portrait, 'Hear footsteps and room ambience.', [
    { kind: 'image', path: photo }, { kind: 'video', path: video },
  ]);
  assert.equal(upload.mock.callCount(), 2);
  assert.deepEqual(input.reference_image_urls, ['portrait fixture', 'event fixture'].map(value =>
    'data:image/jpeg;base64,' + Buffer.from(value).toString('base64')));
  assert.deepEqual(input.reference_video_urls, [cdnUrl]);
  assert.deepEqual({ duration: input.duration, resolution: input.resolution, ratio: input.aspect_ratio, audio: input.audio },
    { duration: 5, resolution: '1080p', ratio: '16:9', audio: true });
  assert.match(input.prompt, /Image 1.*Image 2.*Video 1.*Hear footsteps/);
});

test('accepts a queue ID without URLs and retries only reads', async t => {
  let polls = 0;
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const headers = new Headers(options.headers);
    assert.equal(headers.get('Authorization'), 'Key test-key');
    assert.equal(options.redirect, 'error');
    if (url === modelUrl) {
      assert.equal(options.method, 'POST');
      assert.equal(headers.get('X-Fal-No-Retry'), '1');
      assert.equal(headers.get('X-Fal-Store-IO'), '0');
      assert.equal(headers.get('X-App-Fal-Disable-Fallback'), 'true');
      return accepted();
    }
    assert.equal(options.method, 'GET');
    if (url === statusUrl) {
      if (++polls === 1) return new Response('Gateway failed', { status: 503 });
      return Response.json({ request_id: id, status: 'COMPLETED' });
    }
    assert.equal(url, resultUrl);
    return Response.json({ video: { url: cdnUrl } });
  });
  const remote = await provider.submit(currentModel, { audio: true });
  assert.deepEqual(remote, { id });
  assert.deepEqual(await provider.recover(currentModel, id.toUpperCase()), remote);
  assert.equal(await provider.result(currentModel, id), cdnUrl);
  assert.equal(request.mock.calls.filter(call => call.arguments[1].method === 'POST').length, 1);
  assert.equal(polls, 2);
});

test('an ambiguous submission requires reconciliation after loading the saved visit', async t => {
  const { dir } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, modelUrl);
    assert.equal(options.method, 'POST');
    throw new TypeError('connection lost');
  });
  await render(dir, draft(), []);
  const visit = JSON.parse(await readFile(join(dir, 'visit.json'), 'utf8'));
  assert.equal(visit.phase, 'error');
  assert.equal(visit.jobs[0].state, 'submitting');
  assert.match(visit.error, /Отправка не подтверждена/);
  await render(dir, visit, []);
  assert.equal(request.mock.callCount(), 1);
  assert.match(visit.error, /привяжите его/);
});

test('billing, invalid key and concurrency rejections leave the scene pending', async t => {
  const { dir } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  for (const [status, message] of [[403, /недостатке средств/], [401, /FAL_KEY/], [429, /лимит/]]) {
    const request = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ detail: status === 403 ? detail : 'upstream private fields' }, { status }));
    const visit = draft();
    await render(dir, visit, []);
    assert.equal(visit.phase, 'error');
    assert.equal(visit.jobs[0].state, 'pending');
    assert.equal(visit.jobs[0].remote, undefined);
    assert.equal(visit.jobs[0].sentAt, undefined);
    assert.match(visit.error, message);
    assert.doesNotMatch(visit.error, /upstream private fields/);
    assert.equal(request.mock.callCount(), 1);
    request.mock.restore();
  }
});

test('after replenishment, submits only scene two and keeps the finished first scene', async t => {
  const { dir } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const completed = { state: 'ready', remote: { id: '019a1b2c-3d4e-7f80-9a1b-2c3d4e5f6a7c' } };
  const visit = { ...draft(), goal: 'film', prompts: ['First scene', 'Second scene'], jobs: [completed, { state: 'pending' }] };
  let submissions = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === modelUrl) {
      assert.equal(options.method, 'POST');
      assert.match(JSON.parse(options.body).prompt, /Second scene/);
      if (++submissions === 1) return Response.json({ detail }, { status: 403 });
      return accepted();
    }
    assert.equal(url, statusUrl);
    return Response.json({ request_id: id, status: 'COMPLETED', error_type: 'client_cancelled' });
  });
  await render(dir, visit, []);
  const saved = JSON.parse(await readFile(join(dir, 'visit.json'), 'utf8'));
  assert.equal(saved.jobs[1].state, 'pending');
  await render(dir, saved, []);
  assert.equal(submissions, 2);
  assert.deepEqual(saved.jobs[0], completed);
  assert.equal(saved.jobs[1].remote.id, id);
});

test('saves the completed result before downloading and resumes without polling or resubmitting', async t => {
  const { dir } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const first = draft();
  first.jobs[0] = { state: 'queued', remote: { id } };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = String(input);
    requests.push(url);
    if (url === statusUrl) return Response.json({ request_id: id, status: 'COMPLETED' });
    if (url === resultUrl) return Response.json({ video: { url: cdnUrl } });
    assert.equal(url, cdnUrl);
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    return new Response(null, { status: 503 });
  });
  await render(dir, first, []);
  const saved = JSON.parse(await readFile(join(dir, 'visit.json'), 'utf8'));
  assert.equal(saved.jobs[0].remote.id, id);
  assert.equal(saved.jobs[0].output, cdnUrl);
  assert.ok(saved.jobs[0].remoteCompletedAt);
  await render(dir, saved, []);
  assert.deepEqual(requests, [statusUrl, resultUrl, cdnUrl, cdnUrl]);
});

test('keeps the ID of a rejected completed scene for operator review', async t => {
  const { dir } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, statusUrl);
    return Response.json({ request_id: id, status: 'COMPLETED', error_type: 'content_policy_violation' });
  });
  const visit = draft();
  visit.jobs[0] = { state: 'rendering', remote: { id } };
  await render(dir, visit, []);
  assert.equal(visit.jobs[0].state, 'failed');
  assert.equal(visit.jobs[0].remote.id, id);
  assert.match(visit.error, /проверке контента/);
});
