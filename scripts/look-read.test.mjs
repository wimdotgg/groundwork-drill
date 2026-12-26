import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createClient, createFixtureClient } from './lib/github.mjs';
import { inOrder, readField, readOnly, readText } from './look-read.mjs';

const TARGET = 'octo/demo';
const ok = (data) => ({ status: 200, data });
const denied = (status, message, headers) => ({ status, data: { message }, headers });
const reader = (routes) => readOnly(createFixtureClient(Object.fromEntries(Object.entries(routes).map(([path, answer]) => [`GET ${path}`, answer]))));

test('Look cannot write: the reader is frozen, has two methods and only ever sends GET', async () => {
  const sent = [];
  // The real client, which can send any method and GraphQL; the wire records what it is asked to send.
  const fetchImpl = async (url, { method }) => {
    sent.push(method);
    return new Response(JSON.stringify(url.includes('/counted') ? { total_count: 0, items: [] } : []));
  };
  const read = readOnly(createClient({ env: {}, token: 'unused', fetchImpl }));
  const write = { method: 'DELETE', body: { name: 'x' } };
  await read.get('/a', write);
  await read.list('/b', write);
  await read.list('/counted', { ...write, itemsKey: 'items' });
  await readText(read, { ...write, target: TARGET, path: 'c', branch: 'main' });
  assert.deepEqual(sent, ['GET', 'GET', 'GET', 'GET', 'GET']);
  assert.deepEqual(Object.keys(read), ['get', 'list']);
  assert.ok(Object.isFrozen(read));
});

test('at most six requests run at once, also for a caller that arrives as a slot frees', async () => {
  const gates = [];
  const request = () => {
    const gate = Promise.withResolvers();
    gates.push(gate);
    return gate.promise;
  };
  const read = readOnly({ request });
  for (let index = 0; index < 7; index += 1) read.get('/x');
  await setImmediate();
  assert.equal(gates.length, 6);
  // Registered on the first answer, so it calls after the slot is free and before the waiter has resumed.
  gates[0].promise.then(() => read.get('/x'));
  gates[0].resolve(ok([]));
  await setImmediate();
  assert.equal(gates.length, 7);
  // Once everything has answered, all six slots are free again.
  for (const gate of gates) gate.resolve(ok([]));
  await setImmediate();
  for (const gate of gates) gate.resolve(ok([]));
  await setImmediate();
  for (let index = 0; index < 6; index += 1) read.get('/x');
  await setImmediate();
  assert.equal(gates.length, 14);
});

test('a whole list waits for a slot like any other request', async () => {
  let started = 0;
  const paginate = () => {
    started += 1;
    return new Promise(() => {});
  };
  const read = readOnly({ paginate });
  for (let index = 0; index < 7; index += 1) read.list('/x');
  await setImmediate();
  assert.equal(started, 6);
});

test('results and failures come in list order, whatever finishes first', async () => {
  const failing = async (turns, reason) => {
    for (let turn = 0; turn < turns; turn += 1) await setImmediate();
    throw new Error(reason);
  };
  await assert.rejects(inOrder([failing(5, 'first'), failing(0, 'second')]), /first/);
  assert.deepEqual(await inOrder([setImmediate('a'), 'b']), ['a', 'b']);
});

test('a failed read is named by its field, unless it already has one', async () => {
  assert.equal(await readField('f', Promise.resolve('value')), 'value');
  await assert.rejects(readField('f', Promise.reject(new Error('x'))), { field: 'f' });
  await assert.rejects(readField('f', Promise.reject(Object.assign(new Error('x'), { field: 'own' }))), { field: 'own' });
});

test('403 and 404 are denials, so is a status the caller names; anything else throws', async () => {
  const read = reader({ '/a': denied(404, 'Not Found'), '/b?per_page=100': denied(404, 'Gone'), '/c': denied(409, 'empty'), '/d': denied(500, 'x') });
  assert.deepEqual(await read.get('/a'), { denied: '404 Not Found', status: 404, message: 'Not Found' });
  assert.deepEqual(await read.list('/b'), { denied: '404 Gone', status: 404, message: 'Gone' });
  assert.equal((await read.get('/c', { deniedStatuses: [409] })).denied, '409 empty');
  await assert.rejects(read.get('/c'), { status: 409 });
  await assert.rejects(read.get('/d'), { status: 500 });
});

test('a 403 is a rate limit by message or by header, any other 403 is a denial', async () => {
  const answered = (message, headers) => reader({ '/x': denied(403, message, headers) }).get('/x');
  const limited = [['API rate limit exceeded', {}], ['Forbidden', { 'retry-after': '60' }], ['Forbidden', { 'x-ratelimit-remaining': '0' }]];
  for (const [message, headers] of limited) await assert.rejects(answered(message, headers), /rate limited/);
  assert.equal((await answered('Forbidden', { 'x-ratelimit-remaining': '9' })).denied, '403 Forbidden');
  const listed = (answer) => reader({ '/x?name=y&per_page=100': answer }).list('/x', { query: { name: 'y' } });
  for (const [message, headers] of limited) await assert.rejects(listed(denied(403, message, headers)), /rate limited/);
  await assert.rejects(listed([denied(403, 'Forbidden'), ok([])]), { status: 403, message: /Forbidden/ });
  const next = { link: '<https://api.github.com/x?page=2&per_page=100>; rel="next"' };
  const paged = reader({ '/x?per_page=100': { ...ok([1]), headers: next }, '/x?page=2&per_page=100': denied(403, 'Forbidden', { 'retry-after': '60' }) });
  await assert.rejects(paged.list('/x'), /rate limited/);
});

test('a counted list is complete, denied or an error', async () => {
  const counted = (first, items) => {
    const read = reader({ '/n?name=y&per_page=1': first, '/n?name=y&per_page=100': ok({ items }) });
    return read.list('/n', { itemsKey: 'items', query: { name: 'y' } });
  };
  assert.deepEqual(await counted(ok({ total_count: 1 }), ['one']), { data: ['one'] });
  assert.equal((await counted(denied(404, 'Not Found'), [])).denied, '404 Not Found');
  await assert.rejects(counted(ok({ total_count: 3 }), []), /\/n listed 0 of 3/);
  await assert.rejects(counted(ok({}), []), { status: 200, message: '/n has no total_count' });
});

test('file content is decoded, and an answer that is not base64 of UTF-8 text is a denial', async () => {
  const route = `/repos/${TARGET}/contents/a%20dir/b%23.yml?ref=rel%2F1`;
  const file = (answer) => readText(reader({ [route]: answer }), { target: TARGET, path: 'a dir/b#.yml', branch: 'rel/1' });
  assert.deepEqual(await file(ok({ encoding: 'base64', content: 'b246IHB1\nc2gK\n' })), { data: 'on: push\n' });
  const reason = 'the content is not readable text';
  const unreadable = [{ encoding: 'none', content: '' }, [], { encoding: 'base64', content: Buffer.from([0x6f, 0xff, 0xfe]).toString('base64') },
    { encoding: 'base64', content: Buffer.from('on\0').toString('base64') }];
  for (const answer of unreadable) assert.deepEqual(await file(ok(answer)), { denied: reason, status: 200, message: reason });
  assert.equal((await file(denied(403, 'Forbidden'))).denied, '403 Forbidden');
});
