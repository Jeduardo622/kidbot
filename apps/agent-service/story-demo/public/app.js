const byId = (id) => document.getElementById(id);
const workspace = byId('workspace');
const reader = byId('reader');
const lock = byId('lock');
const composer = byId('composer');
const storyForm = byId('story-form');
const theme = byId('theme');
const code = byId('code');
const choices = byId('choices');
const opening = byId('opening');
const ending = byId('ending');
const selection = byId('selection');
const status = byId('status');
const error = byId('error');
const reconnect = byId('reconnect');
let story = null;
let busy = false;
let viewVersion = 0;

// Cookies can be shared across loopback ports. This origin-scoped value binds
// requests to a presenter tab and grants no access without its HttpOnly cookie.
function presenterTabNonce() {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  try {
    const key = 'kidbot-story-tab';
    const saved = sessionStorage.getItem(key);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    sessionStorage.setItem(key, nonce);
  } catch {
    // This tab can still unlock and write when browser storage is unavailable.
  }
  return nonce;
}

const tabNonce = presenterTabNonce();

const messages = {
  story_blocked: 'This story could not be shared. Try another invented idea.',
  budget_exhausted: 'This demo has reached its writing limit.',
  busy: 'The studio is still writing. Check the session in a moment.',
  invalid_code: 'That code did not open the studio. Enter the code from the current terminal.',
  invalid_input: 'Check the story idea and selection, then try again.',
  expired: 'Your session has expired. Unlock the studio again.',
  unavailable: 'The studio could not finish writing. Check the session or try again.',
  choice_locked: 'A choice has already been made for this story. Check the session to read it.',
  rate_limited: 'Please wait a moment before trying again.',
  offline: 'The local studio could not be reached. Check the terminal and try again.',
};

function clearFeedback() {
  status.textContent = '';
  error.textContent = '';
  reconnect.hidden = true;
}

function setBusy(value) {
  busy = value;
  for (const control of document.querySelectorAll('button, input, textarea'))
    control.disabled = value;
}

function show(screen) {
  workspace.hidden = screen === 'reader';
  reader.hidden = screen !== 'reader';
  composer.hidden = screen !== 'composer';
  lock.hidden = screen !== 'lock';
}

function clearStory() {
  story = null;
  opening.replaceChildren();
  choices.replaceChildren();
  ending.replaceChildren();
  selection.textContent = '';
  byId('reading-age').textContent = '';
  selection.hidden = true;
}

function lockStudio() {
  clearStory();
  storyForm.reset();
  theme.setCustomValidity('');
  code.value = '';
  show('lock');
  return code;
}

function compose() {
  clearStory();
  theme.value = '';
  theme.setCustomValidity('');
  show('composer');
  return byId('composer-title');
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function panel(data, number, container) {
  const section = document.createElement('section');
  section.className = 'panel';
  const heading = element('h2', data.title);
  heading.tabIndex = -1;
  const body = document.createElement('div');
  body.append(heading, element('p', data.caption, 'caption'));
  section.append(element('p', 'Panel ' + number, 'folio'), body);
  container.append(section);
  return heading;
}

function displayStory(data, focusEnding = false) {
  const hasText = (value) => typeof value === 'string' && value.trim().length > 0;
  const validPanel = (value) => hasText(value?.title) && hasText(value?.caption);
  if (
    !hasText(data?.id) ||
    !['4-6', '7-9', '10-12'].includes(data.ageBand) ||
    !validPanel(data.opening) ||
    !Array.isArray(data.choices) ||
    data.choices.length !== 2 ||
    !data.choices.every(hasText) ||
    ![null, 0, 1].includes(data.choice) ||
    !Array.isArray(data.panels) ||
    data.panels.length !== (data.choice === null ? 0 : 2) ||
    !data.panels.every(validPanel)
  )
    throw new Error('unavailable');

  clearStory();
  story = data;
  theme.value = '';
  byId('reading-age').textContent = 'Ages ' + story.ageBand.replace('-', '–');
  let target = panel(story.opening, 1, opening);
  byId('decision').hidden = story.choice !== null;
  if (story.choice === null) {
    story.choices.forEach((label, index) => {
      const button = element('button', label);
      button.type = 'button';
      button.addEventListener('click', () => choose(index));
      choices.append(button);
    });
  } else {
    selection.hidden = false;
    selection.textContent = 'You chose “' + story.choices[story.choice] + '”';
    story.panels.forEach((data, index) => {
      const heading = panel(data, index + 2, ending);
      if (index === 0 && focusEnding) target = heading;
    });
  }
  show('reader');
  return target;
}

async function request(path, body) {
  const options = {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'X-Story-Tab': tabNonce },
  };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('offline');
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error('unavailable');
  }
  if (!response.ok) {
    const failure = new Error(Object.hasOwn(messages, data?.error) ? data.error : 'unavailable');
    failure.status = response.status;
    throw failure;
  }
  return data;
}

// Discard completions from a document that left the screen, including BFCache returns.
async function perform(label, task, render) {
  if (busy) return;
  const version = ++viewVersion;
  clearFeedback();
  setBusy(true);
  status.textContent = label;
  let focusTarget;
  try {
    const data = await task();
    if (version === viewVersion) focusTarget = render(data);
  } catch (failure) {
    if (version !== viewVersion) return;
    let reason = failure.message;
    if (reason === 'invalid_code') {
      focusTarget = lockStudio();
    } else if (reason === 'expired' || failure.status === 401) {
      reason = 'expired';
      focusTarget = lockStudio();
    } else {
      reconnect.hidden = !['offline', 'unavailable', 'choice_locked', 'busy'].includes(reason);
    }
    error.textContent = messages[reason] ?? messages.unavailable;
  } finally {
    if (version === viewVersion) {
      setBusy(false);
      status.textContent = '';
      focusTarget?.focus();
    }
  }
}

function refresh() {
  return perform(
    'Checking presenter access…',
    () => request('/api/session'),
    (data) => {
      if (data?.unlocked !== true) return lockStudio();
      if (data.story) return displayStory(data.story);
      if (!composer.hidden) return theme;
      return compose();
    },
  );
}

byId('unlock-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (busy) return;
  const submitted = code.value.trim();
  code.value = '';
  if (!submitted) {
    code.focus();
    code.reportValidity();
    return;
  }
  void perform(
    'Opening the studio…',
    () => request('/api/unlock', { code: submitted }),
    (data) => (data?.unlocked === true ? compose() : lockStudio()),
  );
});

storyForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (busy) return;
  const idea = theme.value.trim();
  if (idea.length < 3) {
    theme.setCustomValidity('Enter a story idea of at least three characters.');
    theme.reportValidity();
    return;
  }
  const ageBand = new FormData(storyForm).get('ageBand');
  void perform(
    'Writing the opening…',
    () => request('/api/story', { theme: idea, ageBand }),
    displayStory,
  );
});

function choose(choice) {
  if (busy || !story || story.choice !== null) return;
  const id = story.id;
  void perform(
    'Writing the ending…',
    () => request('/api/choice', { id, choice }),
    (data) => displayStory(data, true),
  );
}

theme.addEventListener('input', () => theme.setCustomValidity(''));
byId('example').addEventListener('click', () => {
  theme.value = 'A shy dragon wants to join the school orchestra.';
  theme.setCustomValidity('');
  theme.focus();
});
byId('restart').addEventListener('click', () => {
  if (busy) return;
  clearFeedback();
  compose();
  theme.focus();
});
reconnect.addEventListener('click', refresh);
window.addEventListener('pagehide', () => {
  viewVersion++;
  setBusy(false);
  clearFeedback();
  lockStudio();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void refresh();
});
void refresh();
