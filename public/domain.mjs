export const fields = ['title', 'notes', 'renewalDate'];

export function valuesFor(record, field) {
  return record?.fields[field] ?? [];
}

export function distinctValues(record, field) {
  return [...new Set(valuesFor(record, field).map(({ value }) => value))];
}

// An edit supersedes only values the author had observed. Concurrent values survive.
export function applyOperation(record, operation) {
  const next = {
    id: operation.recordId,
    fields: { ...(record?.fields ?? {}) },
  };
  for (const [field, { observed, value }] of Object.entries(operation.changes)) {
    const current = valuesFor(record, field);
    if (current.some(({ id }) => id === operation.id)) continue;
    const observedIds = new Set(observed);
    next.fields[field] = [
      ...current.filter(({ id }) => !observedIds.has(id)),
      { id: operation.id, value },
    ].sort((left, right) => left.id < right.id ? -1 : 1);
  }
  return next;
}

export function projectRecords(state) {
  const records = { ...state.records };
  for (const { operation } of state.pending) {
    records[operation.recordId] = applyOperation(records[operation.recordId], operation);
  }
  return Object.values(records);
}
