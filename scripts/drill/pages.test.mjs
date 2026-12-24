import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const pagesDirectory = fileURLToPath(new URL('../../docs/drill-pages/', import.meta.url));

test('every drill page has a Status line', () => {
  if (!existsSync(pagesDirectory)) return;
  for (const name of readdirSync(pagesDirectory).filter((entry) => entry.endsWith('.md'))) {
    const text = readFileSync(path.join(pagesDirectory, name), 'utf8');
    assert.match(text, /^Status:/m, `${name} has no line starting with 'Status:'`);
  }
});
