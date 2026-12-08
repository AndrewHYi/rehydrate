import assert from 'node:assert/strict';
import test from 'node:test';
import Rehydrate from '../dist/index.js';

const endpoint = '/api';
const file = new Blob(['abcdefg']);
const options = { name: 'sample', file };
const receipt = n => ({partNumber: n, etag: '"part-' + n + '"'});
const fresh = () => ({key: 'image', uploadId: 'upload'});
const snapshot = n => ({...fresh(), endpoint, requestId: 'session', operationId: 'operation',
  size: file.size, partSize: 3, parts: Array.from({length: n}, (_, i) => receipt(i + 1))});
const json = data => Response.json(data);

function fixture(t, override) {
  const client = new Rehydrate();
  client.setup({endpoint: endpoint + '/', partSize: 3});
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const put = init.method === 'PUT';
    const action = put ? 'PUT' : url.slice(endpoint.length + 1);
    const body = put ? await init.body.text() : JSON.parse(init.body);
    calls.push({action, body, url, init});
    if (put) {
      assert.equal(init.credentials, 'omit');
      assert.equal(init.headers['x-amz-checksum-sha256'], 'signed-' + url.at(-1));
    } else {
      assert.equal(body.implementation, 'rehydrate');
      assert.equal(init.credentials, 'same-origin');
    }
    init.signal?.throwIfAborted();
    const changed = await override?.(action, body, init, url);
    if (changed) return changed;
    if (action === 'resume') return json(null);
    if (action === 'start') return json(fresh());
    if (action === 'sign') {
      const [n] = body.partNumbers;
      return json({urls: [{partNumber: n, url: 'https://store.test/task/' + n,
        checksumSHA256: 'signed-' + n}]});
    }
    if (put) return new Response('', {headers: {ETag: receipt(Number(url.at(-1))).etag}});
    if (action === 'complete') return json({key: fresh().key});
    assert.ok(['checkpoint', 'abort'].includes(action));
    return json({});
  });
  return {client, calls};
}

test('serial PUTs preserve task-issued URLs, bytes, receipt order and progress', async t => {
  const {client, calls} = fixture(t);
  const progress = [], saved = [];
  assert.equal(await client.findSaved(), null);
  const result = await client.add({...options, progress: n => progress.push(n),
    onSaved(n) { assert.equal(calls.at(-1).action, 'checkpoint'); saved.push(n); }});
  assert.equal(result, 'image');
  assert.deepEqual(calls.map(c => c.action), ['resume', 'start', 'sign', 'PUT', 'checkpoint',
    'sign', 'PUT', 'checkpoint', 'sign', 'PUT', 'checkpoint', 'complete']);
  assert.deepEqual(calls.filter(c => c.action === 'PUT').map(c => c.body), ['abc', 'def', 'g']);
  assert.deepEqual(calls.at(-1).body.parts, [receipt(1), receipt(2), receipt(3)]);
  assert.deepEqual(progress, [0, 3/7, 6/7, 1]);
  assert.deepEqual(saved, [1, 2, 3]);
});

for (const n of [0, 2, 3]) test('resume after ' + n + ' receipts reuses identity and sends only missing parts', async t => {
  const {client, calls} = fixture(t, action => action === 'resume' ? json(snapshot(n)) : null);
  const saved = await client.findSaved();
  const progress = [];
  await client.add({...options, saved, progress: p => progress.push(p)});
  assert.equal(progress[0], Math.min(3 * n, file.size) / file.size);
  assert.deepEqual(calls.filter(c => c.action === 'sign').map(c => c.body.partNumbers[0]), [1,2,3].slice(n));
  assert.equal(calls.some(c => c.action === 'start'), false);
  assert.equal(calls.at(-1).body.requestId, saved.operationId);
  assert.deepEqual(calls.at(-1).body.parts, [receipt(1),receipt(2),receipt(3)]);
});

test('bad input and incompatible saved data are rejected before transfer', async t => {
  const empty = new Rehydrate();
  await assert.rejects(empty.add(options), /setup/);
  for (const setup of [{endpoint: ''}, {endpoint, partSize: 0}]) assert.throws(() => empty.setup(setup));
  const {client, calls} = fixture(t);
  for (const invalid of [{name: '', file}, {name: 'x', file: new Blob()}]) await assert.rejects(client.add(invalid));
  for (const patch of [{key: ''}, {uploadId:''}, {operationId:''}, {size:0}, {partSize: -1},
    {parts:null}, {parts:[receipt(2)]}, {parts:[{partNumber:1,etag:'no quotes'}]}, {parts:snapshot(4).parts},
    {size: 6}, {endpoint: '/another'}]) {
    await assert.rejects(client.add({...options, saved:{...snapshot(0), ...patch}}));
  }
  await client.cancel();
  assert.equal(calls.length, 0);
});

for (const [action, reply, message] of [
  ['start', () => json({}), /Missing upload identity/],
  ['sign', () => json({urls: []}), /Invalid signing/],
  ['sign', () => json({urls:[{partNumber:2}]}), /Invalid signing/],
  ['PUT', () => new Response(), /ETag/],
  ['PUT', () => new Response(null, {status:503}), /503/],
  ['checkpoint', () => new Response(null, {status:503}), /503/],
  ['checkpoint', () => { throw new TypeError('offline'); }, /offline/],
  ['complete', () => json({key:'other'}), /Unexpected completion/],
]) test(action + ' failure preserves the resumable upload (' + message + ')', async t => {
  const {client, calls} = fixture(t, actual => actual === action ? reply() : null);
  await assert.rejects(client.add(options), message);
  assert.equal(calls.some(c => c.action === 'abort'), false);
  assert.equal(calls.at(-1).action, action);
});

test('cancellation interrupts a pause and waits for the backend to acknowledge cleanup', async t => {
  const paused = Promise.withResolvers(), cleanup = Promise.withResolvers(), abortSeen = Promise.withResolvers();
  const {client, calls} = fixture(t, async action => {
    if (action === 'abort') { abortSeen.resolve(); await cleanup.promise; }
  });
  const operation = client.add({...options, onSaved(_, signal) {
    paused.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
  }});
  await paused.promise;
  await assert.rejects(client.add(options), /active/);
  assert.throws(() => client.setup({endpoint}), /active/);
  await assert.rejects(client.discard(snapshot(1)), /active/);
  let done = false;
  const cancelled = client.cancel().then(() => { done = true; });
  await abortSeen.promise;
  assert.equal(done, false);
  cleanup.resolve();
  await assert.rejects(operation, {name:'AbortError'});
  await cancelled;
  assert.equal(calls.some(c => c.action === 'complete'), false);
  await client.discard(snapshot(1));
  assert.equal(calls.at(-1).body.requestId, 'operation');
});

for (const abortStatus of [200, 503]) test('denied PUT aborts, cleanup HTTP ' + abortStatus, async t => {
  const {client, calls} = fixture(t, action => {
    if (action === 'PUT') return new Response(null, {status:403});
    if (action === 'abort') return new Response(null, {status:abortStatus});
  });
  await assert.rejects(client.add(options), abortStatus === 200 ? /403/ : AggregateError);
  assert.deepEqual(calls.map(c => c.action), ['start','sign','PUT','abort']);
});

test('immediate cancellation prevents start and the client can be reused', async t => {
  const {client, calls} = fixture(t);
  const pending = client.add(options);
  const cancelled = client.cancel();
  await assert.rejects(pending, {name:'AbortError'});
  await cancelled;
  assert.deepEqual(calls, []);
  assert.equal(await client.add(options), 'image');
});

test('count and completion callbacks survive an observer throwing', async t => {
  const {client} = fixture(t);
  const progress = () => { throw Error('observer'); };
  let response;
  assert.equal(client.count(), 0);
  await client.add({...options, progress, complete(r, key) { assert.equal(key,'image'); response = r; }});
  assert.deepEqual(await response.json(), {key:'image'});
  assert.equal(client.count(), 1);
});

test('failed cleanup rejects both the upload and cancel', async t => {
  const waiting = Promise.withResolvers();
  const {client} = fixture(t, async (action, _, init) => {
    if (action === 'abort') return new Response(null, {status:503});
    if (action === 'sign') {
      waiting.resolve();
      await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    }
  });
  const pending = client.add(options);
  await waiting.promise;
  await Promise.all([assert.rejects(pending, AggregateError), assert.rejects(client.cancel(), AggregateError)]);
});

test('cancel waits for a dispatched completion that already succeeded', async t => {
  const complete = Promise.withResolvers(), committed = Promise.withResolvers();
  const {client, calls} = fixture(t, async action => {
    if (action === 'complete') { complete.resolve(); await committed.promise; }
  });
  const pending = client.add(options);
  await complete.promise;
  const cancelled = client.cancel();
  committed.resolve();
  await cancelled;
  assert.equal(await pending, 'image');
  assert.equal(calls.some(c => c.action === 'abort'), false);
});

for (const persisted of [true, false]) test('resume reconciles a lost checkpoint reply, saved=' + persisted, async t => {
  let offline = true;
  const {client, calls} = fixture(t, (action, body) => {
    if (offline && action === 'checkpoint' && body.partNumber === 2) throw Error('lost reply');
    if (action === 'resume') return json(snapshot(persisted ? 2 : 1));
  });
  await assert.rejects(client.add(options), /lost reply/);
  offline = false;
  const saved = await client.findSaved();
  const firstRun = calls.length;
  assert.equal(await client.add({...options, saved}), 'image');
  assert.deepEqual(calls.slice(firstRun).filter(c => c.action === 'PUT').map(c => c.body), persisted ? ['g'] : ['def','g']);
});

test('an explicitly known layout recovers older receipts and persisted dimensions take priority', async t => {
  const legacy = snapshot(2);
  delete legacy.size;
  delete legacy.partSize;
  let record = legacy;
  const {client} = fixture(t, action => action === 'resume' ? json(record) : null);
  await assert.rejects(client.findSaved(), /Invalid saved/);
  const original = await client.findSaved({size:file.size, partSize:3});
  assert.deepEqual(original, snapshot(2));
  assert.equal(await client.add({...options, saved:original}), 'image');
  record = snapshot(1);
  assert.deepEqual(await client.findSaved({size:999, partSize:50}), record);
});

test('the browser session API stays on its own origin', t => {
  const location = new URL('https://app.test/demo');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {value:location, configurable:true});
  t.after(() => { if (original) Object.defineProperty(globalThis, 'location', original); else delete globalThis.location; });
  const client = new Rehydrate();
  assert.throws(() => client.setup({endpoint:'https://other.test/upload'}), /same-origin/);
  client.setup({endpoint:'/api'});
});
