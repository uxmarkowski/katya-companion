import { katya } from '/persona.js';
import { groupSleepPlans } from '/schedule.js';

const $ = selector => document.querySelector(selector);
const main = $('#main');
const form = $('#chat-form');
const input = $('#message-input');
const send = $('#send-button');
const messagesEl = $('#messages');
const panel = $('#panel');
const STORE = 'your-ai-conversations-v1';
const PREFS = 'your-ai-preferences-v1';
let chats = [];
let preferences = { saveHistory: true };
let current = { id: crypto.randomUUID(), messages: [], updatedAt: Date.now() };
let busy = false;
let failed = false;
let connection = { configured: false, model: '' };
let lifeStatus = null;
let statusRefreshing = false;
let openPanelType = null;
let selectedLifeDay = 'today';
let userContext = { version: 0, facts: [], factCount: 0, updatedAt: 0 };
let profileScope = null;
let resettingContext = false;
let resetRequestId = null;
let toastTimer;

try {
  const savedPrefs = JSON.parse(localStorage.getItem(PREFS) || '{}');
  if (typeof savedPrefs.saveHistory === 'boolean') preferences.saveHistory = savedPrefs.saveHistory;
  const saved = JSON.parse(localStorage.getItem(STORE) || '[]');
  if (preferences.saveHistory && Array.isArray(saved)) {
    chats = saved.filter(c => typeof c?.id === 'string' && Array.isArray(c.messages) && c.messages.length <= 40 &&
      Number.isFinite(c.updatedAt) && c.messages.every(m => m && ['user', 'assistant'].includes(m.role) &&
        typeof m.content === 'string' && m.content.length <= 12000)).slice(0, 30);
  }
} catch { /* The chat remains usable when browser storage is unavailable. */ }

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function notify(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4500);
}

function safeURL(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

function link(title, href) {
  const url = safeURL(href);
  if (!url) return document.createTextNode(title);
  const el = node('a', '', title);
  el.href = url.href;
  el.target = '_blank';
  el.rel = 'noopener noreferrer';
  return el;
}

// Render a small Markdown subset through DOM nodes. Model HTML is always plain text.
function inlineMarkdown(text, parent) {
  const pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`|(https?:\/\/[^\s<>]+)/g;
  let previous = 0;
  for (const match of text.matchAll(pattern)) {
    parent.append(document.createTextNode(text.slice(previous, match.index)));
    if (match[1]) parent.append(link(match[1], match[2]));
    else if (match[3]) parent.append(node('strong', '', match[3]));
    else if (match[4]) parent.append(node('code', '', match[4]));
    else {
      const clean = match[5].replace(/[.,;!?]+$/, '');
      parent.append(link(clean, clean), document.createTextNode(match[5].slice(clean.length)));
    }
    previous = match.index + match[0].length;
  }
  parent.append(document.createTextNode(text.slice(previous)));
}

function renderMarkdown(text, parent) {
  const blocks = text.split(/(```[^\n]*\n[\s\S]*?```)/g);
  for (const block of blocks) {
    if (block.startsWith('```')) {
      const pre = node('pre');
      pre.append(node('code', '', block.replace(/^```[^\n]*\n/, '').replace(/```$/, '')));
      parent.append(pre);
    } else inlineMarkdown(block.replace(/^#{1,4} +(.+)$/gm, '**$1**'), parent);
  }
}

function appendMessage(message) {
  const article = node('article', `message ${message.role}`);
  const label = node('div', 'message-label');
  if (message.role === 'assistant') label.append(icon('spark'));
  label.append(document.createTextNode(message.role === 'user' ? 'Вы' : 'Катя'));
  if (message.role === 'assistant' && message.moodAtReply?.value) {
    label.append(node('span', 'reply-mood', ` · ${message.moodAtReply.value}/5`));
    label.title = `Настроение в момент ответа: ${message.moodAtReply.label}`;
  }
  const content = node('div', 'message-content');
  if (message.role === 'assistant') renderMarkdown(message.content, content);
  else content.textContent = message.content;
  article.append(label, content);
  if (Array.isArray(message.sources) && message.sources.length) {
    const sources = node('div', 'sources');
    for (const source of message.sources.slice(0, 12)) {
      if (typeof source?.url !== 'string' || !safeURL(source.url)) continue;
      sources.append(link(source.title || new URL(source.url).hostname, source.url));
    }
    if (sources.childElementCount) article.append(sources);
  }
  messagesEl.append(article);
}

function scrollToEnd() { messagesEl.scrollTop = messagesEl.scrollHeight; }

function renderConversation() {
  const active = current.messages.length > 0;
  main.classList.toggle('chat-mode', active);
  $('#conversation').hidden = !active;
  messagesEl.replaceChildren();
  for (const message of current.messages) appendMessage(message);
  $('#retry').hidden = !failed;
  $('#suggestions').hidden = active;
  scrollToEnd();
}

function saveHistory() {
  if (!preferences.saveHistory || !current.messages.some(m => m.role === 'assistant')) return;
  const snapshot = {
    id: current.id,
    updatedAt: Date.now(),
    messages: structuredClone(current.messages),
    contextVersion: current.contextVersion ?? userContext.version,
    profileScope,
  };
  chats = [snapshot, ...chats.filter(c => c.id !== current.id)].slice(0, 30);
  try { localStorage.setItem(STORE, JSON.stringify(chats)); }
  catch { notify('История не сохранилась: в браузере недостаточно места.'); }
}

function updateInput() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 135)}px`;
  send.disabled = busy || resettingContext || !connection.configured || !input.value.trim();
}

function updatePresence() {
  const presence = $('#presence');
  presence.classList.toggle('busy', busy);
  presence.classList.toggle('error', !connection.configured);
  const online = lifeStatus?.mood.value === 1 ? 'Онлайн · Немного не в духе' : lifeStatus?.mood.value === 2 ? 'Онлайн · На связи' : 'Онлайн · Готова помочь';
  $('#presence-text').textContent = busy ? 'Читаю сообщение…' : connection.configured ? online : 'Нужно подключить NanoGPT';
  send.setAttribute('aria-label', busy ? 'Ожидаем ответ' : 'Отправить сообщение');
  $('#new-chat').disabled = busy;
  updateInput();
}

function appendThinking() {
  const el = node('div', 'message assistant');
  el.id = 'thinking';
  el.setAttribute('aria-label', 'Помощница готовит ответ');
  const label = node('div', 'message-label', 'Катя');
  const dots = node('div', 'typing');
  dots.append(node('span'), node('span'), node('span'));
  el.append(label, dots, node('p', 'typing-label', 'Проверяю детали. Если нужно — загляну в интернет.'));
  messagesEl.append(el);
  scrollToEnd();
}

async function requestAnswer() {
  if (busy) return;
  busy = true;
  failed = false;
  $('#retry').hidden = true;
  messagesEl.querySelectorAll('.message.error').forEach(el => el.remove());
  updatePresence();
  appendThinking();
  try {
    const lastUser = current.messages.at(-1);
    if (!lastUser.id) lastUser.id = crypto.randomUUID();
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: lastUser.id, contextVersion: userContext.version, messages: current.messages.slice(-39).map(({ role, content }) => ({ role, content })) }),
      signal: AbortSignal.timeout(175000),
    });
    const result = await response.json();
    if (result.userContext) updateUserContext(result);
    if (result.life) updateLife(result.life);
    if (!response.ok) throw new Error(result.error || 'Не удалось получить ответ.');
    if (typeof result.content !== 'string' || !result.content.trim()) throw new Error('Получен пустой ответ. Повторите запрос.');
    const answer = { role: 'assistant', content: result.content, sources: result.sources || [], moodAtReply: result.moodAtReply };
    current.messages.push(answer);
    // Keep requests and saved conversations within the local prototype's limits.
    if (current.messages.length > 38) current.messages = current.messages.slice(-38);
    saveHistory();
    $('#thinking')?.remove();
    appendMessage(answer);
  } catch (error) {
    $('#thinking')?.remove();
    const article = node('article', 'message error');
    const text = error.name === 'TimeoutError' ? 'Ответ задерживается. Попробуйте ещё раз.' :
      error instanceof TypeError ? 'Не удалось связаться с сервером. Проверьте, что он запущен, и повторите.' : error.message;
    article.append(node('div', 'message-content', text));
    messagesEl.append(article);
    failed = true;
    $('#retry').hidden = false;
  } finally {
    busy = false;
    updatePresence();
    scrollToEnd();
    void checkConnection();
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || busy || resettingContext) return;
  if (!connection.configured) { notify('Подключите NanoGPT в локальном файле .env.'); return; }
  if ((current.contextVersion ?? userContext.version) !== userContext.version || (current.profileScope && current.profileScope !== profileScope)) {
    current = { id: crypto.randomUUID(), messages: [], contextVersion: userContext.version, profileScope, updatedAt: Date.now() };
    failed = false;
  }
  if (failed && current.messages.at(-1)?.role === 'user') current.messages.pop();
  failed = false;
  current.messages.push({ id: crypto.randomUUID(), role: 'user', content: text });
  input.value = '';
  renderConversation();
  updateInput();
  void requestAnswer();
});

input.addEventListener('input', updateInput);
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && window.innerWidth > 620) {
    event.preventDefault();
    if (!send.disabled) form.requestSubmit();
  }
});
$('#retry').addEventListener('click', () => { if (!busy && failed) void requestAnswer(); });

function newChat() {
  if (busy) { notify('Дождитесь ответа — затем начнём новый разговор.'); return; }
  current = { id: crypto.randomUUID(), messages: [], contextVersion: userContext.version, profileScope, updatedAt: Date.now() };
  failed = false;
  input.value = '';
  renderConversation();
  updateInput();
  if (panel.open) panel.close();
  input.focus();
}
$('#new-chat').addEventListener('click', () => openPanel('history'));
$('.brand').addEventListener('click', event => { event.preventDefault(); newChat(); });

document.querySelectorAll('[data-prompt]').forEach(button => {
  button.addEventListener('click', () => { input.value = button.dataset.prompt; updateInput(); input.focus(); });
});

function listPanel(items, numbered = false) {
  const list = node('ol', 'panel-list');
  items.forEach(([title, description], index) => {
    const li = node('li');
    if (numbered) li.append(node('span', 'step-number', `0${index + 1}`));
    li.append(node('h3', '', title), node('p', '', description));
    list.append(li);
  });
  return list;
}

function openPanel(type) {
  openPanelType = type;
  const content = $('#panel-content');
  content.replaceChildren();
  const titles = { how: 'Всё начинается с вопроса', features: 'Чем я могу помочь', characters: 'Катя и её близкие', life: 'День Кати', history: 'Наши разговоры', settings: 'Ваше пространство', profile: 'Что я о тебе помню', menu: 'Куда заглянем?' };
  $('#panel-title').textContent = titles[type] || 'Катя';

  if (type === 'how') {
    content.append(listPanel([
      ['Напишите, что вас волнует', 'Задайте вопрос, поделитесь идеей или попросите помочь с задачей. Можно начать с подсказки под персонажем.'],
      ['Разберёмся вместе', 'Я учту контекст разговора. Когда нужны свежие факты, могу искать в интернете и добавлять ссылки на источники.'],
      ['Продолжите в своём темпе', 'Уточняйте, спорьте, задавайте новые вопросы. Разговоры сохраняются в этом браузере, если история включена.'],
    ], true));
    const button = node('button', 'panel-primary', 'Давай попробуем');
    button.addEventListener('click', () => { panel.close(); input.focus(); });
    content.append(button);
  } else if (type === 'features') {
    content.append(listPanel([
      ['Искать и сравнивать', 'Найти свежую информацию, сопоставить варианты и собрать ответ со ссылками на источники.'],
      ['Объяснять простыми словами', 'Разобрать сложную тему, привести пример и ответить на уточнения.'],
      ['Придумывать и писать', 'Обсудить идею, составить план, отредактировать текст или помочь сформулировать мысль.'],
      ['Помнить нить разговора', 'Учитывать текущий чат, настроение и произошедшие события. История чатов — в браузере; состояние Кати — на локальном сервере. Сообщения обрабатываются NanoGPT.'],
    ]));
    content.append(node('p', 'panel-note', 'В этом прототипе доступны диалог и веб-поиск. Действия в других приложениях пока не подключены.'));
  } else if (type === 'characters') {
    const card = node('div', 'character-preview');
    const img = document.createElement('img');
    img.src = '/assets/katya-transparent.png'; img.alt = katya.name;
    const description = node('div');
    description.append(node('strong', '', katya.name), node('p', '', `${katya.age} лет · ${katya.occupation}`), node('span', 'selected-tag', '● Сейчас с вами'));
    card.append(img, description);
    content.append(card, node('p', 'character-bio', katya.bio));
    content.append(node('h3', 'circle-title', 'Люди, которые рядом'));
    content.append(listPanel(katya.circle.map(person => [
      `${person.name}, ${person.age} · ${person.role.toLowerCase()}`,
      person.bio,
    ])));
    content.append(node('h3', 'circle-title character-heading', 'Характер'), node('p', '', katya.character.summary));
  } else if (type === 'life') {
    renderLifePanel(content);
  } else if (type === 'history') {
    content.append(node('p', '', preferences.saveHistory ? 'История чатов хранится в этом браузере. Состояние Кати и учтённые события сохраняются отдельно на локальном сервере.' : 'Сохранение истории чатов в браузере выключено. Состояние Кати и учтённые события сохраняются на локальном сервере.'));
    const fresh = node('button', 'panel-primary', resettingContext ? 'Сбрасываем контекст…' : 'Сбросить контекст');
    fresh.disabled = busy || resettingContext;
    fresh.addEventListener('click', resetUserContext);
    content.append(fresh);
    content.append(node('p', 'context-reset-note', 'Катя забудет сведения о вас и начнёт диалог с чистого листа. История останется для просмотра; её настроение и планы сохранятся.'));
    const memoryButton = node('button', 'memory-link', `Что Катя помнит о вас · ${userContext.factCount}`);
    memoryButton.addEventListener('click', () => openPanel('profile'));
    content.append(memoryButton);
    if (!chats.length) content.append(node('p', '', 'Здесь появится ваш первый разговор после ответа помощницы.'));
    const list = node('div', 'history-list');
    for (const chat of chats.filter(c => !c.profileScope || c.profileScope === profileScope)) {
      const row = node('div', 'history-row');
      const button = node('button', 'history-item');
      const body = node('div', 'history-item-main');
      body.append(node('strong', '', chat.messages.find(m => m.role === 'user')?.content || 'Разговор'));
      const time = node('time', '', new Date(chat.updatedAt).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
      time.dateTime = new Date(chat.updatedAt).toISOString();
      body.append(time); button.append(body, node('span', '', '↗'));
      button.addEventListener('click', () => {
        if (busy) { notify('Дождитесь завершения ответа.'); return; }
        current = structuredClone(chat); failed = false; input.value = '';
        renderConversation(); updateInput(); panel.close(); input.focus();
        if ((chat.contextVersion ?? 0) !== userContext.version) notify('Это разговор до сброса. Новое сообщение начнёт диалог с чистого листа.');
      });
      const remove = node('button', 'history-delete', '×');
      remove.setAttribute('aria-label', 'Удалить разговор');
      remove.addEventListener('click', () => {
        chats = chats.filter(c => c.id !== chat.id);
        try { localStorage.setItem(STORE, JSON.stringify(chats)); } catch { /* Storage may be disabled. */ }
        openPanel('history');
      });
      row.append(button, remove); list.append(row);
    }
    content.append(list);
  } else if (type === 'settings') {
    const row = node('label', 'setting-row');
    const text = node('span');
    text.append(node('strong', '', 'Сохранять историю чатов'), node('small', '', 'В браузере, до 30 разговоров. Состояние Кати хранится отдельно.'));
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = preferences.saveHistory;
    checkbox.addEventListener('change', () => {
      preferences.saveHistory = checkbox.checked;
      try {
        localStorage.setItem(PREFS, JSON.stringify(preferences));
        if (!preferences.saveHistory) { chats = []; localStorage.removeItem(STORE); }
        else saveHistory();
      } catch { notify('Браузер не разрешает сохранить настройку.'); }
      notify(preferences.saveHistory ? 'История чатов включена.' : 'История чатов в браузере удалена. Состояние Кати сохранено.');
    });
    row.append(text, checkbox); content.append(row);
    const modelRow = node('div', 'setting-row');
    const model = node('span');
    model.append(node('strong', '', 'Модель'), node('small', '', connection.model || 'Не подключена'));
    modelRow.append(model, node('span', 'connection', connection.configured ? '● Подключена' : 'Не подключена'));
    content.append(modelRow, node('p', 'settings-note', 'Катя запоминает то, что вы рассказываете о себе, и учитывает настроение. Обработка сообщений и веб-поиск оплачиваются с баланса NanoGPT.'));
  } else if (type === 'profile') {
    content.append(node('p', '', 'Здесь — сведения, которые вы сами рассказали Кате. Можно поправить их в разговоре или сбросить весь контекст в истории.'));
    if (!userContext.facts.length) content.append(node('p', '', 'Пока ничего не знаю о тебе. Расскажи, чем увлекаешься или над чем сейчас работаешь.'));
    const facts = node('ul', 'memory-facts');
    for (const fact of userContext.facts) facts.append(node('li', '', fact.value));
    content.append(facts, node('p', 'context-reset-note', 'Регистрация не нужна. В этом MVP память привязана к IP-адресу: на одном IP она общая. При обработке сообщений контекст передаётся NanoGPT.'));
    const button = node('button', 'panel-primary', 'История и сброс контекста');
    button.addEventListener('click', () => openPanel('history')); content.append(button);
  } else if (type === 'menu') {
    const links = node('div', 'mobile-links');
    for (const [label, target] of [['Как это работает', 'how'], ['Возможности', 'features'], ['Персонажи', 'characters'], ['День Кати', 'life'], ['История', 'history'], ['Настройки', 'settings']]) {
      const button = node('button', '', label); button.addEventListener('click', () => openPanel(target)); links.append(button);
    }
    content.append(links);
  }
  if (!panel.open) panel.showModal();
}

function updateUserContext(result) {
  const incoming = result.userContext;
  const changedScope = profileScope !== null && profileScope !== result.profileScope;
  if (!changedScope && incoming.version < userContext.version) return;
  const changedVersion = incoming.version !== userContext.version;
  profileScope = result.profileScope || profileScope;
  userContext = incoming;
  // Give existing local conversations a scope once; archives never repopulate server memory.
  chats = chats.map(chat => chat.profileScope ? chat : { ...chat, profileScope, contextVersion: chat.contextVersion ?? 0 });
  if (preferences.saveHistory) {
    try { localStorage.setItem(STORE, JSON.stringify(chats)); } catch { /* Storage can be disabled. */ }
  }
  if (changedScope || (changedVersion && current.messages.length)) {
    current = { id: crypto.randomUUID(), messages: [], contextVersion: incoming.version, profileScope, updatedAt: Date.now() };
    failed = false;
    renderConversation();
  } else {
    current.contextVersion ??= incoming.version;
    current.profileScope ??= profileScope;
  }
  if (panel.open && openPanelType === 'profile') openPanel('profile');
}

async function resetUserContext() {
  if (busy || resettingContext) return;
  resettingContext = true;
  resetRequestId ||= crypto.randomUUID();
  updateInput();
  openPanel('history');
  try {
    const response = await fetch('/api/context/reset', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetId: resetRequestId, contextVersion: userContext.version }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Не удалось сбросить контекст.');
    updateUserContext(result);
    if (result.life) updateLife(result.life);
    resetRequestId = null;
    newChat();
    notify('Контекст сброшен. Катя начнёт узнавать вас заново.');
  } catch (error) {
    notify(error.message || 'Не удалось сбросить контекст. Повторите попытку.');
    void checkConnection();
  } finally {
    resettingContext = false;
    updateInput();
    if (panel.open && openPanelType === 'history') openPanel('history');
  }
}

function updateLife(status) {
  lifeStatus = status;
  $('#life-activity').textContent = activityPhrase(status.currentActivity);
  $('#life-activity').title = status.currentActivity.title;
  $('#life-mood').textContent = moodPhrase(status.mood.value);
  $('#life-mood').title = `${status.mood.value}/5`;
  $('#life-mood').dataset.mood = status.mood.value;
  $('#life-mood').setAttribute('aria-label', `${moodPhrase(status.mood.value)}, ${status.mood.value} из 5`);
  if (panel.open && openPanelType === 'life') {
    const scrollTop = panel.scrollTop;
    const content = $('#panel-content');
    content.replaceChildren();
    renderLifePanel(content);
    panel.scrollTop = scrollTop;
  }
}

function activityPhrase(activity) {
  const phrases = {
    'Сон': 'Сплю',
    'Завтрак и утренние дела': 'Завтракаю и собираюсь на день',
    'Неспешное утро': 'Никуда не спешу',
    'Прогулка перед работой': 'Гуляю перед работой',
    'Эскизы для проекта': 'Рисую эскизы для проекта',
    'Обсуждение макетов с Дашей': 'Обсуждаю макеты с Дашей',
    'Работа над иллюстрациями': 'Рисую иллюстрации',
    'Обед и перерыв': 'Обедаю и немного отдыхаю',
    'Доработка макетов': 'Дорабатываю макеты',
    'Подготовка презентации': 'Готовлю презентацию',
    'Правки по проекту': 'Делаю правки по проекту',
    'Сборка материалов для клиента': 'Собираю материалы для клиента',
    'Покупки и дорога домой': 'Иду домой, по пути за продуктами',
    'Ужин и домашние дела': 'Готовлю ужин и занимаюсь домом',
    'Встреча с Алиной': 'Провожу время с Алиной',
    'Уборка и стирка': 'Убираюсь и стираю вещи',
    'Вечер с Никитой': 'Провожу вечер с Никитой',
    'Тихий час для себя': 'Отдыхаю в тишине',
    'Книга перед сном': 'Читаю перед сном',
    'Прогулка и время для себя': 'Гуляю и отдыхаю',
    'Пауза после непростого разговора': 'Беру паузу после непростого разговора',
    'Прогулка после удачной работы': 'Гуляю после работы',
    'Закончить отложенные домашние дела': 'Доделываю домашние дела',
    'Свободный час после домашних дел': 'Отдыхаю, с домашними делами закончила',
    'Обновляю планы': 'Решаю, чем заняться дальше',
  };
  return phrases[activity.title] || { work: 'Занимаюсь работой', rest: 'Отдыхаю', chores: 'Занимаюсь домашними делами' }[activity.category] || 'Занимаюсь своими делами';
}

function moodPhrase(value) {
  return { 1: 'Ужасное настроение', 2: 'Не в настроении', 3: 'Обычное настроение', 4: 'Хорошее настроение', 5: 'Отличное настроение' }[value] || 'Прислушиваюсь к себе';
}

function renderLifePanel(content) {
  if (!lifeStatus) { content.append(node('p', '', 'Загружаем состояние Кати…')); return; }
  const status = lifeStatus;
  const summary = node('div', 'life-summary');
  summary.append(node('span', 'life-eyebrow', 'СЕЙЧАС'), node('h3', '', activityPhrase(status.currentActivity)));
  const mood = node('div', 'mood-scale');
  mood.setAttribute('aria-label', `Настроение ${status.mood.value} из 5`);
  for (let i = 1; i <= 5; i++) mood.append(node('span', i <= status.mood.value ? 'mood-point filled' : 'mood-point'));
  mood.append(node('strong', '', `${status.mood.value}/5 · ${moodPhrase(status.mood.value)}`));
  summary.append(mood, node('p', '', '1 — ужасное · 3 — среднее · 5 — отличное'));
  content.append(summary);
  if (!status.synchronization.caughtUp) content.append(node('p', 'life-sync-note', 'Есть ещё не учтённое сообщение. Повторите его отправку, чтобы обновить состояние.'));
  const time = value => new Intl.DateTimeFormat('ru-RU', { timeZone: status.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
  const categoryNames = { work: 'Работа', rest: 'Отдых', chores: 'Домашние дела' };
  const dayButtons = node('div', 'life-day-buttons');
  dayButtons.setAttribute('role', 'group');
  dayButtons.setAttribute('aria-label', 'День расписания');
  for (const [key, label] of [['today', 'Сегодня'], ['tomorrow', 'Завтра']]) {
    const button = node('button', key === selectedLifeDay ? 'selected' : '', label);
    button.setAttribute('aria-pressed', String(key === selectedLifeDay));
    button.addEventListener('click', () => { selectedLifeDay = key; content.replaceChildren(); renderLifePanel(content); });
    dayButtons.append(button);
  }
  content.append(dayButtons);
  for (const [label, day] of [[selectedLifeDay === 'today' ? 'Сегодня' : 'Завтра', status.plans[selectedLifeDay]]]) {
    const date = new Intl.DateTimeFormat('ru-RU', { timeZone: status.timeZone, day: 'numeric', month: 'long' }).format(new Date(`${day.date}T12:00:00Z`));
    content.append(node('h3', 'schedule-heading', `${label} · ${date}`));
    const list = node('ol', 'schedule-list');
    const past = node('details', 'past-plans');
    const pastList = node('ol', 'schedule-list');
    const groupedPlans = groupSleepPlans(day.items);
    const pastCount = groupedPlans.filter(p => ['completed', 'before-start'].includes(p.status)).reduce((hours, p) => hours + (p.endsAt - p.startsAt) / 3600000, 0);
    past.append(node('summary', '', `Ранее сегодня · ${pastCount} ч`), pastList);
    if (pastCount) content.append(past);
    for (const plan of groupedPlans) {
      const item = node('li', `schedule-item ${plan.status}`);
      item.append(node('span', 'schedule-time', `${time(plan.startsAt)}–${time(plan.endsAt)}`));
      const details = node('div', 'schedule-description');
      details.append(node('strong', '', plan.title), node('small', '', `${categoryNames[plan.category]}${plan.status === 'active' ? ' · сейчас' : plan.status === 'completed' ? ' · завершено' : plan.status === 'before-start' ? ' · до запуска' : ''}`));
      item.append(details);
      if (['completed', 'before-start'].includes(plan.status)) pastList.append(item);
      else list.append(item);
    }
    content.append(list);
  }
  content.append(node('p', 'life-timezone', `Часовой пояс: ${status.timeZone}. Планы могут меняться по ходу дня.`));
  const character = node('details', 'constant-character');
  character.append(node('summary', '', 'Характер Кати · постоянный'), node('p', '', status.character.summary), node('p', '', status.character.principles));
  content.append(character);
}

document.querySelectorAll('[data-panel]').forEach(button => button.addEventListener('click', () => openPanel(button.dataset.panel)));
$('#close-panel').addEventListener('click', () => panel.close());
panel.addEventListener('click', event => {
  const rect = panel.getBoundingClientRect();
  if (event.target === panel && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) panel.close();
});

async function checkConnection() {
  if (statusRefreshing) return;
  statusRefreshing = true;
  try {
    const response = await fetch('/api/status');
    if (!response.ok) throw new Error();
    connection = await response.json();
    if (connection.userContext) updateUserContext(connection);
    if (connection.life) updateLife(connection.life);
    $('#composer-caption').textContent = connection.configured ? 'Ответы с источниками. Решения — за тобой.' : 'Для ответов нужен ключ NanoGPT в локальном .env.';
  } catch {
    connection = { configured: false, model: '' };
    $('#composer-caption').textContent = 'Сервер недоступен. Запустите прототип и обновите страницу.';
  }
  statusRefreshing = false;
  updatePresence();
}

updateInput();
void checkConnection();
setInterval(() => { if (!busy) void checkConnection(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !busy) void checkConnection(); });
