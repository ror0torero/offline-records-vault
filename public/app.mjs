import { distinctValues, fields, projectRecords, valuesFor } from './domain.mjs';
import { emptyDevice, openDeviceStore } from './device-store.mjs';
import { SyncError, synchronize } from './sync.mjs';

const $ = (id) => document.getElementById(id);
const deviceName = new URL(location.href).searchParams.get('device') === 'b' ? 'b' : 'a';
const profile = openDeviceStore(deviceName);
const offlinePreference = 'simulate-offline-' + deviceName;
const labels = { title: 'title', notes: 'notes', renewalDate: 'renewal date' };

let state = emptyDevice();
let simulationOffline = sessionStorage.getItem(offlinePreference) === 'true';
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
  if (saving) return;
  saving = true;
  $('save').disabled = true;
  try {
    const operation = { id: crypto.randomUUID(), recordId, kind, changes };
    state = await profile.update((current) => {
      current.pending.push({ operation });
      return current;
    });
    const projected = projectRecords(state).find((record) => record.id === recordId);
    const focusWasInConflicts = $('conflicts').contains(document.activeElement);
    openEditor(projected);
    render();
    if (focusWasInConflicts) $('editor-heading').focus();
    $('saved').textContent = 'Saved on this device.';
    void runSync();
  } catch {
    showError('The change could not be saved on this device. Your editor still contains the draft.');
  } finally {
    saving = false;
    $('save').disabled = false;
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
  clearTimeout(nextSync);
  if (running || !isOnline()) {
    renderConnection();
    return;
  }
  running = true;
  renderConnection();
  let delay = 15_000;
  try {
    await synchronize(profile, { isOnline });
    retry = 0;
    showError();
  } catch (error) {
    if (error instanceof SyncError && !error.retryable) {
      showError(error.message + ' Changes remain on this device.');
      delay = null;
    } else if (isOnline()) {
      retry += 1;
      const backoff = Math.min(30_000, 800 * 2 ** Math.min(retry, 6));
      delay = backoff / 2 + Math.random() * backoff / 2;
    }
  } finally {
    try {
      state = await profile.read();
    } catch {
      showError('This browser could not open the vault’s local storage.');
      delay = null;
    }
    running = false;
    render();
    if (isOnline() && delay !== null) nextSync = setTimeout(() => void runSync(), delay);
  }
}

$('offline').addEventListener('click', () => {
  simulationOffline = !simulationOffline;
  sessionStorage.setItem(offlinePreference, String(simulationOffline));
  void runSync();
});
$('sync').addEventListener('click', () => void runSync());
window.addEventListener('online', () => void runSync());
window.addEventListener('offline', () => void runSync());

try {
  state = await profile.read();
  render();
  void runSync();
} catch {
  setStatus('Local storage unavailable');
  showError('This browser could not open the vault’s local storage.');
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.mjs', { type: 'module' }).catch(() => {
    showError('Offline reload is unavailable. Keep this page open when editing offline.');
  });
}
