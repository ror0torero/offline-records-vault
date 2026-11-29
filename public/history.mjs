import { fetchJson, SyncError } from './sync.mjs';
import { translate as t } from './language.mjs';
import { historicalChange, fields, distinctValues } from './domain.mjs';

const labels = { title: 'Title', notes: 'Notes', renewalDate: 'Renewal date' };

export function createHistoryPanel({ restore, onSessionEnded }) {
  const panel = document.getElementById('history');
  const load = document.getElementById('history-load');
  const status = document.getElementById('history-status');
  const list = document.getElementById('history-list');
  let selection = {};
  let current;
  let entries = [];
  let online = false;
  let loading = false;
  let message = '';
  let listKey = '';

  function render() {
    panel.hidden = !selection.recordId;
    load.setAttribute('aria-disabled', String(loading || !online || !selection.recordId));
    const info = t(online ? message : 'Connect to load version history.');
    if (status.textContent !== info) status.textContent = info;
    const key = JSON.stringify([entries, current]);
    if (key === listKey) return;
    listKey = key;
    const formerButton = document.activeElement?.dataset.historyKey;
    const expanded = new Set([...list.querySelectorAll('details[open]')].map((element) => element.dataset.sequence));
    const rows = entries.map(({ record, sequence }) => {
      const item = document.createElement('li');
      const details = document.createElement('details');
      details.dataset.sequence = String(sequence);
      details.open = expanded.has(details.dataset.sequence);
      const summary = document.createElement('summary');
      summary.textContent = t('Version {number}', { number: sequence });
      details.append(summary);
      for (const field of fields) {
        const values = distinctValues(record, field);
        if (values.length === 0) continue;
        const row = document.createElement('div');
        row.className = 'history-field';
        const text = document.createElement('span');
        text.textContent = t(labels[field]) + ': ' + values.map((value) => value || t('Empty')).join(' / ');
        row.append(text);
        if (historicalChange(current, record, field)) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = t('Restore');
          button.dataset.historyKey = sequence + '-' + field;
          button.setAttribute('aria-label', t('Restore {field} from version {number}', { field: t(labels[field]).toLowerCase(), number: sequence }));
          button.addEventListener('click', () => restore(selection.context, record, field));
          row.append(button);
        }
        details.append(row);
      }
      item.append(details);
      return item;
    });
    list.replaceChildren(...rows);
    if (formerButton) {
      const replacement = [...list.querySelectorAll('button')].find((button) => button.dataset.historyKey === formerButton);
      (replacement ?? load).focus();
    }
  }

  load.addEventListener('click', async () => {
    const target = selection;
    if (!target.recordId || loading || !online) return;
    loading = true;
    message = 'Loading history…';
    render();
    try {
      const request = target.context.request ?? fetchJson;
      const history = await request('/api/records/' + target.recordId + '/history');
      if (selection !== target) return;
      entries = history;
      message = entries.length ? 'Expand a version to review its values.' : 'No synced versions yet.';
    } catch (error) {
      if (selection !== target) return;
      if (error instanceof SyncError && error.status === 401) onSessionEnded();
      else message = 'Could not load history. Try again when connected.';
    } finally {
      if (selection === target) {
        loading = false;
        render();
      }
    }
  });

  return {
    select(context, record, connected) {
      if (selection.context !== context || selection.recordId !== record?.id) {
        selection = { context, recordId: record?.id };
        entries = [];
        loading = false;
        message = '';
      }
      current = record;
      online = connected;
      render();
    },
  };
}
