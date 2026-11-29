import { fields } from '../public/domain.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUuid = (value) => typeof value === 'string' && uuid.test(value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactly = (value, keys) =>
  isObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function requireInput(condition, message) {
  if (!condition) throw new RequestError(400, 'invalid_input', message);
}

function verifyField(field, value) {
  if (field === 'title') {
    requireInput(typeof value === 'string' && value.trim().length > 0 && value.length <= 100,
      'Title must contain between 1 and 100 characters.');
  }
  if (field === 'notes') {
    requireInput(typeof value === 'string' && value.length <= 1000, 'Notes may contain up to 1,000 characters.');
  }
  if (field === 'renewalDate' && value !== null) {
    const dateShape = typeof value === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value);
    const time = dateShape ? Date.parse(value) : NaN;
    requireInput(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value,
      'Renewal date must be a valid date in YYYY-MM-DD format or null.');
  }
  return value;
}

export function validateOperation(input, key) {
  requireInput(hasExactly(input, ['id', 'recordId', 'kind', 'changes']), 'Provide id, recordId, kind and changes.');
  requireInput(typeof input.id === 'string' && uuid.test(input.id) && key === input.id,
    'Idempotency-Key must match the operation UUID.');
  requireInput(typeof input.recordId === 'string' && uuid.test(input.recordId), 'Record ID must be a UUID.');
  requireInput(input.kind === 'create' || input.kind === 'edit', 'Unknown operation kind.');
  requireInput(isObject(input.changes), 'Changes must be an object.');
  const keys = Object.keys(input.changes);
  requireInput(keys.length > 0 && keys.every((field) => fields.includes(field)), 'Choose at least one supported field.');
  requireInput(input.kind !== 'create' || keys.length === fields.length, 'A new record requires all fields.');

  const changes = {};
  for (const field of fields.filter((name) => Object.hasOwn(input.changes, name))) {
    const change = input.changes[field];
    requireInput(hasExactly(change, ['observed', 'value']) && Array.isArray(change.observed),
      'Each change must include a value and an array of observed version IDs.');
    const observed = change.observed;
    requireInput(observed.length <= 1000 && observed.every((id) => typeof id === 'string' && uuid.test(id)),
      'Observed versions must be UUIDs.');
    requireInput(new Set(observed).size === observed.length, 'Observed versions must be unique.');
    requireInput(input.kind === 'create' ? observed.length === 0 : observed.length > 0,
      'Each edit must reference a version the author observed.');
    changes[field] = { observed: [...observed].sort(), value: verifyField(field, change.value) };
  }
  return { id: input.id, recordId: input.recordId, kind: input.kind, changes };
}

export function validateCursor(value) {
  const cursor = Number(value ?? '0');
  requireInput(/^(0|[1-9]\d*)$/.test(value ?? '0') && Number.isSafeInteger(cursor), 'Invalid change cursor.');
  return cursor;
}
