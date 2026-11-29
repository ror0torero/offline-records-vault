import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translate } from '../public/language.mjs';

test('Hindi copy localizes dynamic labels without changing user data', () => {
  assert.equal(translate('Save record', {}, 'hi'), 'रिकॉर्ड सेव करें');
  assert.equal(translate('Version {number}', { number: 7 }, 'hi'), 'संस्करण 7');
  assert.equal(translate('Keep {field} version {number}', { field: 'Statement {number}', number: 2 }, 'hi'),
    'Statement {number} का संस्करण 2 रखें');
  assert.equal(translate('Version {number}', { number: 7 }, 'en'), 'Version 7');
  assert.equal(translate('Example file.txt', {}, 'hi'), 'Example file.txt');
});
