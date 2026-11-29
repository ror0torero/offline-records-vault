import { describeAttachment, downloadAttachment, listAttachments, retryAttachment } from './attachments.mjs';
import { fetchJson, SyncError } from './sync.mjs';
import { translate as t } from './language.mjs';
import { downloadBlob } from './download.mjs';

export function createAttachmentPanel({ onQueued, uploadRequest, onHistoryMismatch, onSessionEnded }) {
  const el = (id) => document.getElementById(id);
  const panel = el('attachments');
  const form = el('attachment-form');
  const input = el('attachment-file');
  const add = el('attachment-add');
  const list = el('attachment-list');
  const status = el('attachment-status');
  let selection = {};
  let connected = false;
  let remote = [];
  let queued = [];
  let loading = 0;
  let submitting = false;
  let message = '';
  let uploadStatus = '';
  let listKey = '';

  function setStatus(value) {
    if (status.textContent !== t(value)) status.textContent = t(value);
  }

  function render() {
    panel.hidden = !selection.recordId;
    add.setAttribute('aria-disabled', String(submitting));
    const received = new Set(remote.map(({ id }) => id));
    const pending = queued.filter(({ id }) => !received.has(id));
    const key = JSON.stringify([remote, pending.map(({ meta: { id }, error }) => [id, error]), connected]);
    if (key !== listKey) {
      listKey = key;
      const focused = list.contains(document.activeElement) ? document.activeElement.dataset : null;
      const target = selection;
      const rows = [
        ...remote.map((file) => item(file, connected ? 'Available' : 'Connect to download',
          connected ? [['Download', () => saveDownload(target, file)]] : [])),
        ...pending.map((entry) => {
          const actions = [['Save local copy', () => saveLocalCopy(target, entry)]];
          if (entry.error && connected) actions.push(['Retry', () => retry(target, entry)]);
          return item(entry.meta, entry.error || 'Waiting to upload', actions);
        }),
      ];
      list.replaceChildren(...rows);
      if (focused) {
        const buttons = [...list.querySelectorAll('button')].filter(({ dataset }) => dataset.fileId === focused.fileId);
        const replacement = buttons.find(({ dataset }) => dataset.action === focused.action) ?? buttons[0] ?? add;
        replacement.focus();
      }
    }
    const uploadMessage = connected && pending.some(({ error }) => !error) ? uploadStatus : '';
    setStatus(message || uploadMessage || (!remote.length && !pending.length ? 'No attachments yet.' : ''));
  }

  function item(file, detail, actions) {
    const row = document.createElement('li');
    const description = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = file.name;
    const subtitle = document.createElement('small');
    subtitle.textContent = Math.ceil(file.size / 1024) + ' KiB · ' + t(detail);
    description.append(title, subtitle);
    row.append(description);
    const controls = document.createElement('div');
    controls.className = 'attachment-actions';
    for (const [action, run] of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = t(action);
      button.dataset.fileId = file.id;
      button.dataset.action = action;
      button.setAttribute('aria-label', t(action) + ' ' + file.name);
      button.addEventListener('click', () => {
        if (button.getAttribute('aria-disabled') === 'true') return;
        button.setAttribute('aria-disabled', 'true');
        void run().finally(() => { button.removeAttribute('aria-disabled'); });
      });
      controls.append(button);
    }
    if (controls.childElementCount) row.append(controls);
    return row;
  }

  function requestFor(target) {
    return target.context.request ?? fetchJson;
  }

  function handle(error, target, fallback) {
    if (selection !== target) return;
    if (error instanceof SyncError && error.status === 401) {
      onSessionEnded();
    } else {
      message = error instanceof SyncError ? error.message : fallback;
      render();
    }
  }

  async function saveDownload(target, file) {
    try {
      const blob = await downloadAttachment(requestFor(target), file.id);
      if (selection !== target) return;
      downloadBlob(blob, file.name);
    } catch (error) {
      handle(error, target, 'Could not download the attachment.');
    }
  }

  async function saveLocalCopy(target, entry) {
    if (selection !== target) return;
    try {
      downloadBlob(entry.file.slice(0, entry.file.size, 'application/octet-stream'), entry.meta.name);
    } catch (error) {
      handle(error, target, 'Could not save the local copy.');
    }
  }

  async function retry(target, entry) {
    try {
      await retryAttachment(target.context.profile.uploads, uploadRequest(target.context), entry);
      if (selection !== target) return;
      message = '';
      await refresh(false);
      onQueued();
    } catch (error) {
      if (selection === target && error instanceof SyncError && error.historyMismatch) onHistoryMismatch(target.context);
      handle(error, target, 'Could not retry the attachment.');
    }
  }

  async function refresh(network = true) {
    const target = selection;
    if (!target.recordId) return;
    const turn = ++loading;
    try {
      const pending = await target.context.profile.uploads.list();
      if (selection !== target || turn !== loading) return;
      queued = pending.filter((entry) => entry.recordId === target.recordId);
      render();
      if (network && connected) {
        const files = await listAttachments(requestFor(target), target.recordId);
        if (selection !== target || turn !== loading) return;
        remote = files;
        render();
      }
    } catch (error) {
      if (turn === loading) handle(error, target, 'Could not load attachments. Reconnect and try again.');
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const target = selection;
    const file = input.files?.[0];
    if (!file || !target.recordId || submitting) return;
    submitting = true;
    message = 'Saving file on this device…';
    render();
    try {
      const entry = await describeAttachment(target.recordId, file);
      if (selection !== target) return;
      await target.context.profile.uploads.add(entry);
      if (selection !== target) return;
      input.value = '';
      message = '';
      await refresh(false);
      onQueued();
    } catch (error) {
      handle(error, target, error.message || 'Could not save the file on this device.');
    } finally {
      if (selection === target) {
        submitting = false;
        render();
      }
    }
  });

  return {
    select(context, recordId, online) {
      const changed = selection.context !== context || selection.recordId !== recordId;
      if (selection.context !== context) uploadStatus = '';
      connected = online;
      if (changed) {
        selection = { context, recordId };
        remote = [];
        queued = [];
        message = '';
        submitting = false;
        input.value = '';
      }
      render();
      if (changed) void refresh();
    },
    setUploadStatus(value) {
      uploadStatus = value;
      render();
    },
    refresh,
  };
}
