import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { distinctValues, historicalChange } from '../public/domain.mjs';
import { openStore, seedRecordId } from '../src/store.mjs';

test('a history restore writes a new version without overwriting unrelated fields', () => {
  const store = openStore(':memory:', { seed: true });
  try {
    const original = store.history(seedRecordId)[0].record;
    store.write({ id: randomUUID(), recordId: seedRecordId, kind: 'edit', changes: {
      title: { observed: [original.fields.title[0].id], value: 'New title' },
      notes: { observed: [original.fields.notes[0].id], value: 'New notes' },
    } });
    const latest = store.history(seedRecordId)[0].record;
    const restoreId = randomUUID();
    store.write({ id: restoreId, recordId: seedRecordId, kind: 'edit', changes: {
      notes: historicalChange(latest, original, 'notes'),
    } });
    const [restored, intervening, prior] = store.history(seedRecordId);
    assert.equal(restored.operation.id, restoreId);
    assert.deepEqual(distinctValues(restored.record, 'notes'), distinctValues(original, 'notes'));
    assert.deepEqual(distinctValues(restored.record, 'title'), ['New title']);
    assert.deepEqual(distinctValues(intervening.record, 'notes'), ['New notes']);
    assert.deepEqual(prior.record, original);
  } finally {
    store.close();
  }
});

test('history restore preserves an unseen edit and declines ambiguous source or current values', () => {
  const store = openStore(':memory:', { seed: true });
  try {
    const original = store.history(seedRecordId)[0].record;
    const edit = (notes, observed) => store.write({ id: randomUUID(), recordId: seedRecordId, kind: 'edit',
      changes: { notes: { value: notes, observed } } });
    const first = edit('Device A', [original.fields.notes[0].id]);
    const stale = store.history(seedRecordId)[0].record;
    const restore = historicalChange(stale, original, 'notes');
    edit('Device B', [first.operationId]);
    edit(restore.value, restore.observed);
    const conflict = store.history(seedRecordId)[0].record;
    assert.deepEqual(new Set(distinctValues(conflict, 'notes')), new Set(['Device B', ...distinctValues(original, 'notes')]));
    assert.equal(historicalChange(conflict, original, 'notes'), null);
    assert.equal(historicalChange(stale, conflict, 'notes'), null);
    assert.equal(historicalChange(stale, original, 'title'), null);
  } finally {
    store.close();
  }
});
