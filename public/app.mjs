import { distinctValues, fields, projectRecords, valuesFor } from './domain.mjs';
import { emptyDevice, openDeviceStore } from './device-store.mjs';
import { SyncError, synchronize } from './sync.mjs';
import { getSession, profileKey, sessionRequest, signIn } from './session.mjs';

const $ = (id) => document.getElementById(id);
const privateMode = document.querySelector('meta[name="vault-mode"]').content === 'private';
const deviceName = new URL(location.href).searchParams.get('device') === 'b' ? 'b' : 'a';
const demoOfflinePreference = 'simulate-offline-' + deviceName;
const labels = { title: 'title', notes: 'notes', renewalDate: 'renewal date' };
const channel = privateMode && 'BroadcastChannel' in window ? new BroadcastChannel('records-vault-session') : null;

let state = emptyDevice();
let simulationOffline = !privateMode && sessionStorage.getItem(demoOfflinePreference) === 'true';
let active;
let expiryTimer;
let editor = null;
let creating = false;
let dirty = false;
let saving = false;
let running = false;
let retry = 0;
let nextSync;
let listKey = '';

$('device-' + deviceName).setAttribute('aria-current', 'page');

const isOnline = () => navigator.onLine && !simulationOffline;

function setStatus(message) {
  if ($('status').textContent !== message) $('status').textContent = message;
}

function showError(message = '') {
  $('notification').textContent = message;
  $('notification').hidden = !message;
}

function renderConnection() {
  $('offline').setAttribute('aria-pressed', String(simulationOffline));
  $('offline').textContent = simulationOffline ? 'Reconnect' : 'Simulate offline';
  $('sync').disabled = !isOnline() || running;
  $('sign-out').disabled = !navigator.onLine;
  const pending = state.pending.length;
  if (!isOnline()) {
    setStatus(pending === 0 ? 'Offline · No changes waiting' : 'Offline · ' + pending + ' waiting to sync');
  } else if (running) {
    setStatus('Syncing…');
  } else if (retry) {
    setStatus('Connection interrupted · Retrying');
  } else if (pending) {
    setStatus(pending + ' waiting to sync');
  } else {
    setStatus(state.cursor ? 'Online · Up to date' : 'Online · Ready to sync');
  }
}

function showSignIn(message = '', focus = false) {
  $('vault-content').hidden = true;
  $('sign-in-panel').hidden = false;
  showError(message);
  if (focus) $('device-credential').focus();
}

function lock(message = '') {
  clearTimeout(nextSync);
  clearTimeout(expiryTimer);
  const previous = active;
  active = undefined;
  previous?.controller?.abort();
  if (previous) void previous.profile.close().catch(() => {});
  openEditor(null);
  state = emptyDevice();
  renderList([]);
  running = false;
  retry = 0;
  saving = false;
  $('save').disabled = false;
  simulationOffline = false;
  $('device-credential').value = '';
  showSignIn(message, Boolean(previous));
}

async function openWorkspace(session) {
  const key = session ? profileKey(session.accountId, session.deviceId) : deviceName;
  const controller = session ? new AbortController() : null;
  const context = {
    profile: openDeviceStore(key),
    controller,
    request: session ? sessionRequest(session.id, controller.signal) : undefined,
  };
  active = context;
  const initial = await context.profile.read();
  if (active !== context) return;
  if (session) {
    const remaining = new Date(session.expiresAt).getTime() - Date.now();
    if (remaining <= 0) {
      lock('The session expired. Sign in again.');
      return;
    }
    expiryTimer = setTimeout(() => lock('The session expired. Saved edits stay on this device.'), remaining);
  }
  state = initial;
  $('sign-in-panel').hidden = true;
  $('vault-content').hidden = false;
  render();
  if (session) $('vault-title').focus();
  void runSync();
}

function renderList(records) {
  const key = JSON.stringify([records, editor?.id, creating]);
  if (key === listKey) return;
  listKey = key;
  const previousFocus = document.activeElement?.dataset.recordId;
  const entries = records.map((record) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.recordId = record.id;
    const titles = distinctValues(record, 'title');
    button.textContent = titles.length === 1 ? titles[0] : 'Record title needs review';
    if (record.id === editor?.id) button.setAttribute('aria-current', 'true');
    const conflicting = fields.some((field) => distinctValues(record, field).length > 1);
    if (conflicting) {
      const note = document.createElement('small');
      note.textContent = 'Review conflicting edits';
      button.append(note);
    }
    button.addEventListener('click', () => {
      if (!mayDiscardDraft()) return;
      openEditor(record);
      render();
      $('editor-heading').focus();
    });
    item.append(button);
    return item;
  });
  $('records').replaceChildren(...entries);
  $('record-count').textContent = String(records.length);
  $('empty').hidden = records.length > 0;
  if (previousFocus) entries.find((item) => item.firstChild.dataset.recordId === previousFocus)?.firstChild.focus();
}

function openEditor(record, isNew = false) {
  editor = record;
  creating = isNew;
  dirty = false;
  $('editor').hidden = !record && !isNew;
  $('editor-empty').hidden = Boolean(record) || isNew;
  $('editor-heading').textContent = isNew ? 'New record' : 'Record details';
  $('cancel').hidden = !isNew;
  $('stale').hidden = true;
  $('saved').textContent = '';
  for (const field of fields) {
    const options = distinctValues(record, field);
    $(field).disabled = options.length > 1;
    $(field).value = options.length === 1 ? options[0] ?? '' : '';
    if ($(field).disabled) $(field).setAttribute('aria-describedby', 'conflict-' + field);
    else $(field).removeAttribute('aria-describedby');
  }
  renderConflicts();
}

function renderConflicts() {
  const blocks = [];
  for (const field of fields) {
    const options = distinctValues(editor, field);
    if (options.length < 2) continue;
    const block = document.createElement('section');
    const heading = document.createElement('h3');
    heading.id = 'conflict-' + field;
    heading.textContent = 'Resolve conflicting ' + labels[field];
    block.className = 'conflict';
    block.append(heading);
    const list = document.createElement('ul');
    options.forEach((value, index) => {
      const item = document.createElement('li');
      const text = document.createElement('span');
      text.textContent = value === null || value === '' ? 'Empty' : value;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Keep this version';
      button.setAttribute('aria-label', 'Keep ' + labels[field] + ' version ' + (index + 1));
      button.addEventListener('click', () => {
        const selected = editor;
        if (!selected || !$('editor').reportValidity()) return;
        const changes = readEdits();
        if (!changes) return;
        const observed = valuesFor(selected, field).map(({ id }) => id);
        changes[field] = { observed, value };
        void saveOperation(selected.id, 'edit', changes);
      });
      item.append(text, button);
      list.append(item);
    });
    block.append(list);
    blocks.push(block);
  }
  $('conflicts').replaceChildren(...blocks);
}

function render() {
  const records = projectRecords(state);
  const selected = records.find((record) => record.id === editor?.id);
  if (!creating) {
    if (!editor && records.length) {
      openEditor(records[0]);
    } else if (selected && JSON.stringify(selected) !== JSON.stringify(editor)) {
      if (dirty) $('stale').hidden = false;
      else openEditor(selected);
    }
  }
  renderConnection();
  renderList(records);
}

async function saveOperation(recordId, kind, changes) {
  const context = active;
  if (!context || saving) return;
  saving = true;
  $('save').disabled = true;
  try {
    const operation = { id: crypto.randomUUID(), recordId, kind, changes };
    const savedState = await context.profile.update((current) => {
      current.pending.push({ operation });
      return current;
    });
    if (active !== context) return;
    state = savedState;
    const projected = projectRecords(state).find((record) => record.id === recordId);
    const focusWasInConflicts = $('conflicts').contains(document.activeElement);
    openEditor(projected);
    render();
    if (focusWasInConflicts) $('editor-heading').focus();
    $('saved').textContent = 'Saved on this device.';
    void runSync();
  } catch {
    if (active === context) showError('The change could not be saved on this device. Your editor still contains the draft.');
  } finally {
    if (active === context) {
      saving = false;
      $('save').disabled = false;
    }
  }
}

function readEdits() {
  const changes = {};
  for (const field of fields) {
    if ($(field).disabled) continue;
    const oldValues = valuesFor(editor, field);
    const value = field === 'renewalDate' ? $(field).value || null : $(field).value;
    if (field === 'title' && !value.trim()) {
      showError('Give the record a title.');
      $('title').focus();
      return null;
    }
    if (creating || oldValues[0]?.value !== value) {
      changes[field] = { observed: oldValues.map(({ id }) => id), value };
    }
  }
  return changes;
}

function mayDiscardDraft() {
  return !dirty || confirm('Discard the unsaved changes to this record?');
}

$('editor').addEventListener('input', () => { dirty = true; });
$('editor').addEventListener('submit', (event) => {
  event.preventDefault();
  const changes = readEdits();
  if (!changes) return;
  if (Object.keys(changes).length === 0) {
    $('saved').textContent = 'No changes to save.';
    return;
  }
  void saveOperation(editor?.id ?? crypto.randomUUID(), creating ? 'create' : 'edit', changes);
});

$('new').addEventListener('click', () => {
  if (!mayDiscardDraft()) return;
  openEditor(null, true);
  render();
  $('title').focus();
});
$('cancel').addEventListener('click', () => {
  if (!mayDiscardDraft()) return;
  openEditor(null);
  render();
  $('new').focus();
});

async function runSync() {
  const context = active;
  if (!context) return;
  clearTimeout(nextSync);
  if (running || !isOnline()) {
    renderConnection();
    return;
  }
  running = true;
  renderConnection();
  let delay = 15_000;
  try {
    await synchronize(context.profile, { isOnline: () => active === context && isOnline(), request: context.request });
    if (active === context) {
      retry = 0;
      showError();
    }
  } catch (error) {
    if (active !== context) return;
    if (privateMode && error instanceof SyncError && error.status === 401) {
      lock('The session ended or changed. Saved edits stay on this device.');
    } else if (error instanceof SyncError && !error.retryable) {
      showError(error.message + ' Changes remain on this device.');
      delay = null;
    } else if (isOnline()) {
      retry += 1;
      const backoff = Math.min(30_000, 800 * 2 ** Math.min(retry, 6));
      delay = backoff / 2 + Math.random() * backoff / 2;
    }
  } finally {
    if (active === context) await finishSync(context, delay);
  }
}

async function finishSync(context, delay) {
  try {
    const current = await context.profile.read();
    if (active === context) state = current;
  } catch {
    if (active === context) showError('This browser could not open the vault’s local storage.');
    delay = null;
  }
  if (active !== context) return;
  running = false;
  render();
  if (isOnline() && delay !== null) nextSync = setTimeout(() => void runSync(), delay);
}

$('offline').addEventListener('click', () => {
  simulationOffline = !simulationOffline;
  if (!privateMode) sessionStorage.setItem(demoOfflinePreference, String(simulationOffline));
  void runSync();
});
$('sync').addEventListener('click', () => void runSync());
window.addEventListener('online', () => void runSync());
window.addEventListener('offline', () => void runSync());

async function signInFromForm(event) {
  event.preventDefault();
  $('sign-in').disabled = true;
  try {
    const session = await signIn($('device-credential').value.trim());
    channel?.postMessage('changed');
    await openWorkspace(session);
  } catch (error) {
    lock(error instanceof SyncError && error.status === 401
      ? 'The device credential is invalid or expired.' : 'The vault could not open. Check your connection and try again.');
  } finally {
    $('device-credential').value = '';
    $('sign-in').disabled = false;
  }
}

async function signOut() {
  const context = active;
  if (!context || saving || $('sign-out').disabled || !mayDiscardDraft()) return;
  $('sign-out').disabled = true;
  try {
    await context.request('/api/session', { method: 'DELETE' });
    channel?.postMessage('changed');
    if (active === context) lock();
  } catch (error) {
    if (active !== context) return;
    if (error instanceof SyncError && error.status === 401) lock('The session has already ended.');
    else showError('Could not sign out. Check your connection and try again.');
  } finally {
    if (active === context) renderConnection();
  }
}

if (privateMode) {
  $('workspace-label').textContent = 'Private workspace';
  $('device-a').parentElement.hidden = true;
  $('sign-out').hidden = false;
  $('sign-in-form').addEventListener('submit', (event) => void signInFromForm(event));
  $('sign-out').addEventListener('click', () => void signOut());
  channel?.addEventListener('message', () => {
    if (active) lock('The session changed in another tab. Saved edits stay on this device.');
  });
  window.addEventListener('pagehide', (event) => {
    if (event.persisted && active) lock('Reload the page to resume the vault.');
  });
  try {
    await openWorkspace(await getSession());
  } catch (error) {
    lock(error instanceof SyncError && error.status === 401 ? '' : 'Connect to the vault to sign in.');
  }
} else {
  try {
    await openWorkspace();
  } catch {
    showError('This browser could not open the vault’s local storage.');
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.mjs', { type: 'module' }).catch(() => {
      showError('Offline reload is unavailable. Keep this page open when editing offline.');
    });
  }
}
