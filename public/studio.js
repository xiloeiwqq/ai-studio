const stage = document.querySelector('#stage');
const alertBox = document.querySelector('#alert');
const meta = document.querySelector('#visit-meta');
const sessionKey = 'singularity-film-visit';
const states = { pending: 'Ожидает', submitting: 'Отправка', queued: 'В очереди',
  rendering: 'Генерация', ready: 'Готово', failed: 'Сбой' };
const interviewTypes = 'video/mp4,video/quicktime,video/webm,audio/webm,audio/mpeg,audio/mp4,audio/wav,.m4a';
const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const button = (label, action, style = '') => `<button type="button" class="${style}" data-action="${action}">${label}</button>`;
const fileInput = (label, asset, accept) =>
  `<label>${label}<input type="file" data-upload="${asset}" accept="${accept}"></label>`;
const box = (title, body) => `<section class="panel"><h2>${title}</h2>${body}</section>`;
const description = (title, hint) => `<header class="heading"><h1>${title}</h1><p>${hint}</p></header>`;
const actions = (...items) => `<div class="actions">${items.join('')}</div>`;
const frame = content => `<div class="frame">${content}</div>`;
const base = () => '/api/visits/' + visit.id;
const media = asset => base() + '/media/' + asset;
const download = (label, asset, style = '') =>
  `<a class="button ${style}" download href="${media(asset)}?download=1">${label}</a>`;
const art = (file, style = '') => `<img class="art ${style}" src="/figma/${file}" alt="">`;
const stepNames = ['Начало визита', 'Портрет и интервью', 'Монтаж', 'Ролик готов'];
const facts = ['Фильм начнётся с твоего <em>настоящего интервью</em>.',
  'За интервью последует скачок на <em>три года вперёд</em>.',
  'Портрет помогает ИИ сохранить <em>твою внешность</em> в будущих сценах.'];

let config;
let visit;
let library = [];
let camera;
let cameraRequest = 0;
let recording;
let pollTimer;
let busy = false;
let draft = {};
let showingMaterials = false;
let screenKey;
let fact = 0;

const interviewLimit = () => visit?.story ? config.interviewSeconds : 30;

async function api(url, method = 'GET', body, type = 'application/json') {
  const response = await fetch(url, { method, ...(body === undefined ? {} : {
    headers: { 'Content-Type': type }, body: type === 'application/json' ? JSON.stringify(body) : body,
  }) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Запрос не выполнен.');
  return value;
}

function showError(message) {
  const dialog = document.querySelector('dialog[open]');
  const target = dialog ? dialog.querySelector('.dialog-error') || dialog.appendChild(document.createElement('p')) : alertBox;
  if (dialog) target.className = 'dialog-error error';
  target.textContent = message;
  target.hidden = !message;
}

async function action(callback, control) {
  if (busy) return;
  busy = true;
  if (control) control.disabled = true;
  showError('');
  try { await callback(); }
  catch (error) { showError(error.message === 'Failed to fetch' ? 'Проверьте, запущен ли сервер киностудии.' : error.message); }
  finally {
    busy = false;
    if (control?.isConnected) control.disabled = false;
  }
}

function stopCamera() {
  cameraRequest++;
  camera?.stream.getTracks().forEach(track => track.stop());
  camera = undefined;
}

function remember() {
  const imports = stage.querySelector('.slide:not([inert]) .import-tools');
  if (imports) draft.importOpen = imports.open;
  const eventPicker = stage.querySelector('.slide:not([inert]) .story-events');
  if (eventPicker) draft.eventsOpen = eventPicker.open;
  for (const field of stage.querySelectorAll('.slide:not([inert]) [data-draft]')) {
    draft[field.dataset.draft] = field.type === 'checkbox' ? field.checked : field.value;
  }
}

function setVisit(value) {
  const previous = visit?.id;
  const previousPhase = visit?.phase;
  visit = value;
  if (visit) sessionStorage.setItem(sessionKey, visit.id);
  else sessionStorage.removeItem(sessionKey);
  if (previous !== visit?.id) {
    showingMaterials = visit?.jobs[0].state === 'ready';
    fact = 0;
    draft = { first: visit?.prompts[0], second: visit?.prompts[1],
      goals: visit?.story?.goals,
      photo: visit?.references.find(id => library.some(item => item.id === id && item.kind === 'image')),
      video: visit?.references.find(id => library.some(item => item.id === id && item.kind === 'video')) };
    if (visit?.story && visit.story.setting !== 'goals' && !visit.references.length) {
      draft.photo = library.find(item => item.kind === 'image')?.id;
      if (!draft.photo) draft.video = library.find(item => item.kind === 'video')?.id;
    }
    window.scrollTo(0, 0);
  }
  if (previousPhase !== 'draft' && visit?.phase === 'draft' && visit.jobs[0].state === 'ready') showingMaterials = true;
  paint();
  poll();
}

function startPage() {
  return `<section class="start">
    <div class="watermark">${art('watermark.png')}</div>
    ${art('hero-dots-low.svg', 'hero-dots low')}${art('hero-dots-high.svg', 'hero-dots high')}
    <div class="hero-collage" aria-hidden="true">
      ${texture('hero-check')}${texture('hero-check-side')}${texture('hero-ruler')}
      ${art('hero-portrait.png', 'hero-photo')}${art('hero-book.png', 'hero-book')}
      ${art('hero-sparks-left.svg', 'hero-sparks left')}${art('hero-sparks-right.svg', 'hero-sparks right')}
    </div>
    <div class="start-copy"><h1>Ты в Сингулярити<br>через три года</h1>
    <p>Расскажи о себе и своих целях.<br>Посмотри, как может сложиться твоя жизнь в колледже.</p></div>
    <form id="new-visit" class="start-form">
      <button class="primary" type="submit">Начать съёмку</button>
      <label class="check"><input name="consent" type="checkbox" required>
        <span>Согласие на обработку портрета и интервью для создания ролика.</span></label>
    </form>
  </section>`;
}

const texture = (style) => `<span class="texture ${style}" aria-hidden="true">${art('print-texture.png')}</span>`;
const stickers = () => `<span class="stickers" aria-hidden="true">${art('sticker-plane.svg')}${art('sticker-bike.svg')}${art('sticker-rocket.svg')}</span>`;

function screenHeader(index, muted) {
  const progress = `<div class="progress"><span aria-hidden="true">Шаг ${index + 1} из 4</span><ol aria-label="Этапы визита">
    ${stepNames.map((name, i) => `<li title="${name}" class="${i <= index ? 'filled' : ''}" ${i === index ? 'aria-current="step"' : ''}><span class="sr-only">${name}</span></li>`).join('')}</ol></div>`;
  return `<header class="screen-header"><div class="studio-logo ${muted ? 'muted-logo' : ''}" role="img" aria-label="Сингулярити">
    ${art(muted ? 'logo-muted.svg' : 'logo-blue.svg')}<span>${art('logo-letter.svg')}</span></div>${progress}</header>`;
}

function videoPreview(asset, fallback) {
  if (camera?.asset === asset) return '<video id="camera" autoplay muted playsinline aria-label="Изображение камеры"></video>';
  if (asset === 'portrait' && visit.portrait) return `<img alt="Портрет посетителя" src="${media(asset)}?v=${visit.portrait}">`;
  if (asset === 'interview' && visit.interview) return `<video controls playsinline preload="metadata" src="${media(asset)}?v=${visit.interview.version}" aria-label="Интервью"></video>`;
  return fallback;
}

function capturePage() {
  const running = Boolean(recording);
  const locked = visit.jobs[0].state === 'ready';
  const asset = camera?.asset ?? (visit.interview ? 'interview' : 'portrait');
  const recordActions = running
    ? `<div class="record-status">${art('recording-dot.svg')}<span id="record-time" role="timer">00:00</span>
      <button type="button" class="icon-button" data-action="stop-record" title="Остановить запись" aria-label="Остановить запись">${art('close-icon.svg')}</button></div>`
    : camera?.asset === 'portrait' ? button('Снять портрет', 'take-photo', 'primary')
    : camera?.asset === 'interview' ? button('Запись', 'record', 'primary')
    : !visit.portrait ? button('Включить камеру', 'portrait-camera', 'primary')
    : visit.interview ? `<p class="record-status">Готово ${art('done-icon.svg')}</p>${button('Перезаписать', 'interview-camera', 'secondary')}`
    : button('Записать интервью', 'interview-camera', 'primary');
  return `<div class="split-screen"><div class="visual-pane">${panelArt()}
    <div class="camera-area">${frame(videoPreview(asset, 'Зеркальная демонстрация камеры'))}${stickers()}${texture('capture-check')}</div>
    </div><section class="capture-copy side-pane">
    <h1>Расскажи о себе<br>на видео</h1><p class="accent-text">Представься и расскажи, чего хочешь достичь в колледже.</p>
    <ul class="questions">${['Что тебе нравится делать сейчас?', 'Какой проект ты хочешь создать?', 'Каким результатом ты бы гордился через три года?'].map(question => `<li>${art('question-icon.svg')}${question}</li>`).join('')}</ul>
    <div class="capture-controls"><p>До ${interviewLimit()} секунд.</p>${recordActions}</div>
    ${running ? '' : `<div class="capture-tools">
      ${camera ? button('Отмена', 'stop-camera', 'ghost') : visit.portrait && !locked ? button('Переснять портрет', 'portrait-camera', 'ghost') : ''}
      <details class="import-tools" ${draft.importOpen ? 'open' : ''}><summary>Загрузить файл</summary>
      ${locked ? '' : fileInput('Портрет', 'portrait', 'image/jpeg,image/png,image/webp')}
      ${fileInput('Аудио или видео из SalesHub', 'interview', interviewTypes)}
      <label>Начало фрагмента, секунды<input type="number" data-draft="trim" min="0" max="7200" value="${escape(draft.trim || 0)}"></label></details></div>`}
    <div class="capture-next"><button type="button" class="violet" data-action="materials"
      ${!visit.portrait || (visit.story && !visit.interview) || running ? 'disabled' : ''}>Дальше →</button></div>
    </section></div>`;
}

const panelArt = () => art('panel-dots-low.svg', 'panel-dots low') + art('panel-dots-high.svg', 'panel-dots high');

function eventSelect(kind, label, name, locked = false) {
  const options = library.filter(item => item.kind === kind).map(item =>
    `<option value="${item.id}" ${draft[name] === item.id ? 'selected' : ''}>${escape(item.title)}</option>`);
  const selected = library.find(item => item.id === draft[name]);
  const preview = selected && (kind === 'image' ? `<img alt="" src="/api/events/${selected.id}/media">` :
    `<video controls playsinline preload="metadata" src="/api/events/${selected.id}/media" aria-label="Видео мероприятия"></video>`);
  return `<label>${label}<select data-draft="${name}" ${locked ? 'disabled' : ''}><option value="">Не выбрано</option>${options.join('')}</select></label>` +
    (preview ? frame(preview) : '');
}

function storyPage() {
  const locked = visit.jobs[0].state === 'ready';
  const goalSetting = visit.story.setting === 'goals';
  const hasEvent = draft.photo || draft.video;
  const settingFields = goalSetting ? '' :
    `<details class="import-tools story-events" ${draft.eventsOpen ?? !hasEvent ? 'open' : ''}><summary>Кадры колледжа</summary>
      ${eventSelect('image', 'Фото мероприятия', 'photo', locked)}
      ${eventSelect('video', 'Видео мероприятия', 'video', locked)}
      ${locked ? '' : button('Открыть библиотеку', 'events', 'ghost')}
    </details>`;
  return description('Твоё будущее в колледже', goalSetting ? 'По твоему рассказу ИИ создаст место действия и всё, что будет вокруг тебя.' :
    'Проверь интервью и напиши, к каким целям ты хочешь прийти за три года.') +
    `<form id="future-film" class="grid">
      ${box('Сейчас', frame(videoPreview('interview', 'Сначала запиши интервью.')) +
        '<p>Твоё интервью откроет фильм.</p>' +
        button('← К съёмке', 'capture', 'ghost'))}
      ${box('Три года спустя', `<label>${goalSetting && !locked ? 'Уточни цели, если хочешь' : 'Какие цели из интервью показать в фильме?'}
        <textarea data-draft="goals" maxlength="${config.goalsLimit}" ${goalSetting ? '' : 'required'} ${locked ? 'readonly' : ''}
          placeholder="${goalSetting ? 'Если оставить поле пустым, киоск распознает речь из интервью.' : 'Хочу сделать свою игру и собрать команду.'}">${escape(draft.goals)}</textarea></label>
        <p>В первой сцене будущего ты добиваешься этих целей. Во второй показываем, к чему ещё тебя это привело.</p>
        ${settingFields}`)}
      <section class="panel wide">
        ${config.ai ? '' : '<p class="error">Генерация станет доступна после настройки ключа FAL_KEY.</p>'}
        ${goalSetting || hasEvent ? '' : '<p class="hint">Для фильма нужно выбрать хотя бы одно фото или видео колледжа.</p>'}
        <label class="check"><input type="checkbox" data-draft="approved" required ${draft.approved ? 'checked' : ''}>
          <span>${goalSetting ? `Я согласен отправить портрет и цели в fal.ai.${locked ? '' : ' Если поле целей пустое, я согласен отправить звук интервью для распознавания.'}` :
            'Я согласен отправить портрет, текст целей и выбранные кадры колледжа в fal.ai. Запись интервью остаётся в киностудии.'}</span></label>
        <p class="hint">Две сцены будущего генерируются со звуком. Запуск платный.</p>
        <button class="primary" type="submit"
          ${config.ai && visit.interview && (goalSetting || hasEvent) ? '' : 'disabled'}>Создать мой фильм</button>
      </section>
    </form>`;
}

function editPage() {
  if (visit.story) return storyPage();
  const firstReady = visit.jobs[0].state === 'ready';
  const controls = config.ai ? '' : '<p class="error">Генерация станет доступна после настройки ключа FAL_KEY.</p>';
  const first = `<label>Описание сцены<textarea data-draft="first" maxlength="1200"
    placeholder="Герой входит в зал. Камера следует за ним. Слышны шаги и голоса." ${firstReady ? 'readonly' : ''}>${escape(firstReady ? visit.prompts[0] : draft.first)}</textarea></label>` +
    (firstReady ? `<p class="hint">Первая сцена готова и будет использована в фильме.</p>${actions(download('Скачать сцену 1', 'scene1'))}` : '');
  const second = `<label>Описание сцены<textarea data-draft="second" maxlength="1200"
    placeholder="Герой обсуждает проект на хакатоне. Слышны разговор и стук клавиш.">${escape(draft.second)}</textarea></label>` +
    eventSelect('image', 'Фото мероприятия', 'photo') + eventSelect('video', 'Видео мероприятия', 'video') +
    button(library.length ? 'Добавить материал' : 'Загрузить первый материал', 'events', 'ghost');
  return description('Портрет и интервью', 'Проверьте материалы, задайте две сцены и подтвердите генерацию.') +
    `<div class="grid">${box('Сцена 1 · Портрет и описание', first)}
      ${box('Сцена 2 · Событие', second)}
      <section class="panel wide">
        <p class="hint">${visit.legacy ? 'Этот визит использует прежние настройки генерации.' : 'Wan 3.0 создаёт видео и звук. За каждую новую сцену fal.ai списывает средства с аккаунта.'}</p>
        <label class="check"><input type="checkbox" data-draft="approved" ${draft.approved ? 'checked' : ''}>
          <span>Материалы проверены. Я согласен отправить портрет и выбранные материалы мероприятия в fal.ai для генерации.</span></label>
        ${controls}
        ${actions(button('← К съёмке', 'capture', 'ghost'), button('Собрать фильм', 'start-film', 'primary'),
          firstReady ? '' : button('Сгенерировать только сцену 1', 'start-first'))}
      </section>
    </div>`;
}

function processingPage() {
  const uncertain = visit.jobs.some(job => job.state === 'submitting');
  const failed = visit.jobs.some(job => job.state === 'failed');
  const resume = visit.phase === 'error' ?
    `<form id="resume-visit" class="stack">
      <p class="error">${escape(visit.error)}</p>
      ${uncertain ? '<label>ID задания из fal.ai<input name="requestId" autocomplete="off"></label><label class="check"><input type="checkbox" name="notSubmitted"> Проверил очередь fal.ai. Запрос не принят, можно отправить заново.</label>' : ''}
      ${failed ? '<label class="check"><input type="checkbox" name="retry" required> Подтверждаю новый платный запрос для неуспешной сцены.</label>' : ''}
      <div class="actions"><button class="primary" type="submit">Продолжить обработку</button>
      ${visit.canRevise ? button('Вернуться к материалам', 'revise-visit') : ''}</div>
    </form>` : '';
  if (visit.phase === 'error') return `<section class="error-screen">
    ${art('error-dots-left.svg', 'error-dots left')}${art('error-dots-right.svg', 'error-dots right')}
    <div class="error-word">${art('error-word.png')}</div>
    <div class="error-copy"><h1>Что-то пошло не так</h1><p>Материалы сохранены в визите.</p>${resume}
    ${button('На главную', 'finish', 'ghost')}</div></section>`;
  const montage = visit.phase === 'editing' ? 'В работе' : 'В очереди';
  return `<div class="split-screen"><div class="visual-pane">${panelArt()}
    <section class="montage-card"><h1>${visit.goal === 'first' ? 'Готовим твою сцену' : 'Монтируем твой ролик'}</h1>
    <p>Оставь окно открытым, пока fal.ai обрабатывает материалы.</p>
    <ul class="rows" aria-live="polite">${visit.jobs.slice(0, visit.goal === 'first' ? 1 : 2).map((job, i) => `<li><span class="state-icon ${job.state === 'ready' ? 'is-ready' : ''}">${job.state === 'ready' ? art('done-icon.svg') : i + 1}</span><div>${visit.story ? ['Твои цели', 'Что получилось сверх плана'][i] : 'Сцена ' + (i + 1)}: <span class="state-label">${states[job.state]}</span>
      ${job.id ? `<code class="reqid">${escape(job.id)}</code>` : ''}
      ${job.sentAt && !job.id ? `<small class="reqid">Отправка ${escape(new Date(job.sentAt).toLocaleString('ru-RU'))}</small>` : ''}</div></li>`).join('')}
      ${visit.goal === 'first' ? '' : `<li><span class="state-icon montage-index">3</span><div>Монтаж: ${montage}</div></li>`}</ul>
    ${stickers()}${texture('capture-check')}</section></div>
    <aside class="side-pane montage-aside"><h2>А ты знал?</h2><p aria-live="polite" id="fact">${facts[fact]}</p>
    ${button('Ещё факт →', 'fact', 'violet')}<div class="delivery-card"><h3>Не хочешь ждать?</h3><p>Скопируй ID визита, чтобы открыть его позже.</p>${button('Копировать ID', 'copy-id', 'ghost')}</div></aside></div>`;
}

function resultPage() {
  const local = frame(`<video controls playsinline preload="metadata" src="${media('film')}" aria-label="Готовый ролик"></video>`);
  const delivery = `<div class="qr" id="qr">${visit.delivery ? '<p class="hint">Готовим QR-код…</p>'
    : '<p class="hint">Для выдачи по QR настройте адрес киоска в локальной сети. Сейчас фильм доступен для скачивания на этом компьютере.</p>'}</div>
    <details class="import-tools"><summary>Оставить Telegram</summary><form id="contact" class="stack"><label>Имя пользователя Telegram
      <input name="telegram" value="${escape(visit.telegram ? '@' + visit.telegram : '')}" placeholder="@username" autocomplete="off">
    </label><div><button type="submit">Сохранить контакт</button></div></form></details>`;
  return `<div class="result-screen"><div class="watermark">${art('watermark.png')}</div>${art('hero-dots-high.svg', 'result-dots')}
    <section class="result-player"><div class="result-frame">${local}<p>${visit.story ? 'Твоё интервью и три года спустя' : 'Твоя история начинается здесь'}</p></div>${texture('result-ruler')}
      ${actions(download('Скачать MP4 ↓', 'film', 'white'), download('Сцена 1', 'scene1', 'on-purple'), download('Сцена 2', 'scene2', 'on-purple'))}</section>
    <section class="result-copy"><h1>Ролик готов!</h1><div class="delivery-card"><h2>Видео можно скачать</h2>${delivery}</div>
    ${button('На главную', 'finish', 'white')}</section></div>`;
}

function paint() {
  const index = !visit ? 0 : visit.phase === 'draft' ? 1 : visit.phase === 'ready' ? 3 : 2;
  const editing = showingMaterials;
  const pages = [startPage, editing ? editPage : capturePage, processingPage, resultPage];
  const key = ['intro', editing ? 'materials' : 'capture', visit?.phase === 'error' ? 'error' : 'montage', 'result'][index];
  const previous = stage.querySelector('.slide:not([inert])');
  const changed = Boolean(previous && screenKey !== key);
  screenKey = key;
  const slide = document.createElement('article');
  slide.className = `slide screen-${key}`;
  slide.dataset.screen = key;
  slide.innerHTML = screenHeader(index, key === 'error') + pages[index]();
  stage.replaceChildren(slide);
  if (changed) {
    window.scrollTo(0, 0);
    slide.querySelector('h1')?.setAttribute('tabindex', '-1');
    slide.querySelector('h1')?.focus({ preventScroll: true });
    if (typeof slide.animate === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      previous.inert = true;
      previous.setAttribute('aria-hidden', 'true');
      previous.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
      previous.querySelectorAll('video').forEach(video => video.pause());
      previous.classList.add('slide-leaving');
      stage.prepend(previous);
      const timing = { duration: 420, easing: 'cubic-bezier(.22,.7,.25,1)' };
      previous.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(100%)' }], timing)
        .finished.then(() => previous.remove(), () => previous.remove());
      slide.animate([{ transform: 'translateX(-100%)' }, { transform: 'translateX(0)' }], timing);
    }
  }
  meta.innerHTML = visit ? `<div class="meta">ID визита <code class="code">${escape(visit.id)}</code></div>
    ${actions(button('Копировать ID', 'copy-id', 'ghost'), button('Завершить визит', 'finish', 'ghost'))}` : '';
  const preview = stage.querySelector('#camera');
  if (preview && camera) preview.srcObject = camera.stream;
  if (visit?.phase === 'ready' && visit.delivery) void showQR(visit.id);
}

async function showQR(id) {
  const qr = document.querySelector('#qr');
  try {
    const data = await api('/api/visits/' + id + '/share');
    if (!qr?.isConnected) return;
    qr.replaceChildren();
    const img = document.createElement('img');
    img.src = data.qr;
    img.alt = 'QR-код для скачивания MP4';
    const link = document.createElement('a');
    link.href = data.url;
    link.textContent = 'Ссылка на MP4';
    qr.append(img, link);
  } catch (error) {
    if (qr?.isConnected) qr.textContent = error.message;
  }
}

function poll() {
  clearTimeout(pollTimer);
  if (!['processing', 'editing'].includes(visit?.phase)) return;
  const id = visit.id;
  pollTimer = setTimeout(async () => {
    try {
      const current = await api('/api/visits/' + id);
      if (visit?.id !== id) return;
      if (JSON.stringify(current) !== JSON.stringify(visit)) setVisit(current);
      else poll();
    } catch (error) {
      if (visit?.id !== id) return;
      showError(error.message);
      poll();
    }
  }, 1800);
}

async function openCamera(asset) {
  if (asset === 'interview' && !visit.portrait) throw new Error('Сначала сделайте или загрузите портрет.');
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Камера недоступна по этому адресу. Откройте киоск на localhost.');
  remember();
  stopCamera();
  const request = cameraRequest;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, frameRate: { ideal: 24, max: 30 } },
      audio: asset === 'interview',
    });
    if (request !== cameraRequest) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    camera = { asset, stream };
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (camera?.stream !== stream) return;
        releaseCapture();
        paint();
        showError('Камера или микрофон отключены. Подключите устройство и повторите запись.');
      }, { once: true });
    }
  } catch (error) {
    const reason = { NotAllowedError: 'Доступ к устройству запрещён в браузере.',
      NotFoundError: 'Камера или микрофон не найдены.', NotReadableError: 'Камера или микрофон заняты.' };
    paint();
    throw new Error(reason[error.name] || error.message);
  }
  paint();
}

function fileType(file) {
  const suffix = file.name?.toLowerCase().split('.').at(-1);
  const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav' };
  if (file.type === 'audio/x-m4a') return 'audio/mp4';
  return !file.type || file.type === 'application/octet-stream' ? types[suffix] || 'application/octet-stream' : file.type;
}

function validateSize(file) {
  const limit = fileType(file).startsWith('image/') ? 8 : 80;
  if (file.size > limit * 1024 * 1024) throw new Error(`Файл превышает ${limit} МБ.`);
}

async function saveAsset(asset, file, start = 0) {
  validateSize(file);
  const next = await api(`${base()}/${asset}?start=${encodeURIComponent(start)}`, 'PUT', file, fileType(file));
  if (next.story?.setting === 'goals' && next.jobs[0].state !== 'ready' && next.interview?.version !== visit.interview?.version) {
    draft.goals = next.story.goals;
  }
  draft.approved = false;
  stopCamera();
  setVisit(next);
}

async function takePhoto() {
  const video = document.querySelector('#camera');
  if (!video?.videoWidth) throw new Error('Подождите, пока камера покажет изображение.');
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(video.videoWidth, 1280);
  canvas.height = Math.round(canvas.width * video.videoHeight / video.videoWidth);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  const photo = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .92));
  if (!photo) throw new Error('Не удалось получить кадр с камеры.');
  remember();
  stopCamera();
  paint();
  await saveAsset('portrait', photo);
}

function stopRecording() {
  if (recording?.recorder.state === 'recording') recording.recorder.stop();
}

function releaseCapture() {
  clearInterval(recording?.timer);
  const recorder = recording?.recorder;
  recording = undefined;
  if (recorder?.state === 'recording') recorder.stop();
  stopCamera();
}

function startRecording() {
  if (!window.MediaRecorder || !camera) throw new Error('Запись недоступна в этом браузере.');
  const type = ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
    .find(value => MediaRecorder.isTypeSupported(value));
  if (!type) throw new Error('Браузер не поддерживает запись интервью.');
  const recorder = new MediaRecorder(camera.stream, {
    mimeType: type, videoBitsPerSecond: 2_000_000, audioBitsPerSecond: 96_000,
  });
  const chunks = [];
  let bytes = 0;
  recorder.addEventListener('dataavailable', event => {
    if (recording?.recorder !== recorder || !event.data.size) return;
    bytes += event.data.size;
    if (bytes > 12 * 1024 * 1024) {
      releaseCapture();
      paint();
      showError('Запись получилась слишком большой. Запишите интервью ещё раз.');
      return;
    }
    chunks.push(event.data);
  });
  recorder.addEventListener('stop', () => {
    if (recording?.recorder !== recorder) return;
    clearInterval(recording.timer);
    const seconds = performance.now() - recording.started;
    recording = undefined;
    stopCamera();
    paint();
    if (seconds < 2000 || !chunks.length) return showError('Запишите минимум две секунды интервью.');
    void action(() => saveAsset('interview', new Blob(chunks, { type: type.split(';')[0] })));
  });
  recorder.addEventListener('error', () => {
    if (recording?.recorder !== recorder) return;
    releaseCapture();
    paint();
    showError('Запись прервалась. Попробуйте ещё раз или загрузите файл.');
  });
  remember();
  recorder.start(1000);
  recording = { recorder, started: performance.now(), timer: setInterval(() => {
    if (!recording) return;
    const seconds = Math.floor((performance.now() - recording.started) / 1000);
    const counter = document.querySelector('#record-time');
    if (counter) counter.textContent = `00:${String(seconds).padStart(2, '0')}`;
    if (seconds >= interviewLimit()) stopRecording();
  }, 250) };
  paint();
}

async function launch(goal, control) {
  remember();
  if (!config.ai) throw new Error('Настройте FAL_KEY и перезапустите сервер.');
  const recognize = visit.story?.setting === 'goals' && visit.jobs[0].state !== 'ready' && !draft.goals?.trim();
  const label = control?.textContent;
  if (recognize && control) control.textContent = 'Распознаём интервью…';
  try {
    const response = await api(base() + '/start', 'POST', { goal, goals: draft.goals, first: draft.first, second: draft.second,
      approved: draft.approved, approvedAudio: recognize && draft.approved, references: [draft.photo, draft.video].filter(Boolean) });
    if (response.story) draft.goals = response.story.goals;
    stopCamera();
    setVisit(response);
  } finally {
    if (recognize && control) control.textContent = label;
  }
}

function refreshLibraryList() {
  document.querySelector('#event-list').innerHTML = library.map(item =>
    `<li><a href="/api/events/${item.id}/media" target="_blank" rel="noopener">${escape(item.title)}</a> · ${item.kind === 'image' ? 'фото' : 'видео'}</li>`).join('');
}

const commands = {
  'portrait-camera': () => openCamera('portrait'),
  'interview-camera': () => openCamera('interview'),
  'stop-camera': () => { remember(); stopCamera(); paint(); },
  'take-photo': takePhoto,
  record: startRecording,
  'stop-record': stopRecording,
  materials: () => { remember(); stopCamera(); showingMaterials = true; paint(); },
  capture: () => { remember(); showingMaterials = false; paint(); },
  fact: () => {
    fact = (fact + 1) % facts.length;
    stage.querySelector('#fact').innerHTML = facts[fact];
  },
  'start-film': () => launch('film'),
  'start-first': () => launch('first'),
  'revise-visit': async () => {
    const updated = await api(base() + '/resume', 'POST', { revise: true });
    draft.approved = false;
    showingMaterials = true;
    setVisit(updated);
  },
  'copy-id': async () => { await navigator.clipboard.writeText(visit.id); showError('ID визита скопирован.'); },
  finish: () => { stopCamera(); setVisit(null); },
  events: () => { refreshLibraryList(); document.querySelector('#events').showModal(); },
  restore: () => document.querySelector('#restore').showModal(),
};

document.addEventListener('click', event => {
  const control = event.target.closest('button[data-action]');
  if (!control) return;
  const name = control.dataset.action;
  if (name === 'close') return control.closest('dialog').close();
  if (recording && name !== 'stop-record') return showError('Сначала остановите запись интервью.');
  if (commands[name] && config) void action(commands[name], control);
});
document.addEventListener('change', event => {
  const control = event.target;
  if (control.matches('select[data-draft]')) { remember(); paint(); return; }
  if (!control.dataset.upload || !control.files[0]) return;
  if (recording) return showError('Сначала остановите запись интервью.');
  remember();
  void action(() => saveAsset(control.dataset.upload, control.files[0],
    control.dataset.upload === 'interview' ? draft.trim : 0), control);
});
document.addEventListener('input', event => {
  if (!event.target.dataset.draft || event.target.dataset.draft === 'approved') return;
  const checklist = stage.querySelector('[data-draft=approved]');
  if (checklist) checklist.checked = false;
});

document.addEventListener('submit', event => {
  const form = event.target;
  event.preventDefault();
  const fields = new FormData(form);
  const forms = {
    'future-film': () => launch('film', event.submitter),
    'new-visit': async () => setVisit(await api('/api/visits', 'POST', { consent: fields.has('consent') })),
    'restore-visit': async () => {
      const target = await api('/api/visits/' + encodeURIComponent(fields.get('id').trim().toLowerCase()));
      stopCamera();
      form.closest('dialog').close();
      setVisit(target);
    },
    'import-event': async () => {
      const file = fields.get('file');
      validateSize(file);
      const item = await api('/api/events?title=' + encodeURIComponent(fields.get('title')), 'POST', file, fileType(file));
      library.unshift(item);
      form.reset();
      refreshLibraryList();
      if (visit?.phase === 'draft' && visit.story?.setting !== 'goals' && !(visit.story && visit.jobs[0].state === 'ready')) {
        remember();
        draft[item.kind === 'image' ? 'photo' : 'video'] = item.id;
        draft.approved = false;
        draft.eventsOpen = true;
        paint();
      }
    },
    'resume-visit': async () => setVisit(await api(base() + '/resume', 'POST',
      { requestId: fields.get('requestId'), notSubmitted: fields.has('notSubmitted'), retry: fields.has('retry') })),
    contact: async () => {
      visit = await api(base() + '/contact', 'PUT', { telegram: fields.get('telegram') });
      form.querySelector('input').value = visit.telegram ? '@' + visit.telegram : '';
      showError('Контакт сохранён.');
    },
  };
  const handler = forms[form.getAttribute('id')];
  if (handler) void action(handler, event.submitter);
});

async function init() {
  try {
    [config, library] = await Promise.all([api('/api/config'), api('/api/events')]);
    const id = sessionStorage.getItem(sessionKey);
    if (id) {
      try { setVisit(await api('/api/visits/' + encodeURIComponent(id))); return; }
      catch (error) { sessionStorage.removeItem(sessionKey); showError(error.message); }
    }
    paint();
  } catch (error) {
    showError('Киоск не подключён к серверу. Проверьте запуск и обновите страницу.');
  }
}
window.addEventListener('pagehide', releaseCapture);
void init();
