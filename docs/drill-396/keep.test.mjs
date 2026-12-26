import { test } from 'node:test';

test('the drill keeps this test', () => {
  if (1 + 1 !== 2) throw new Error();
});
