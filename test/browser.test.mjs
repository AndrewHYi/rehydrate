import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {chromium, firefox} from 'playwright';

const bytes = Buffer.from('abcdefghijklmnop');
const checksum = data => createHash('sha256').update(data).digest('base64');
async function listen(t, handler) {
  const server = createServer(async (req, res) => {
    try { await handler(req, res); }
    catch { res.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

for (const engine of [chromium, firefox]) test(engine.name() + ' resumes in a new tab using persisted receipts', async t => {
  const stored = new Map(), puts = [], actions = [], parts = [];
  const upload = {key: 'object', uploadId: 'multipart', size: bytes.length, partSize: 3, parts};
  const storage = await listen(t, async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', app);
    res.setHeader('Access-Control-Allow-Methods', 'PUT');
    res.setHeader('Access-Control-Allow-Headers', 'x-amz-checksum-sha256');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const [, task, number] = req.url.split('/');
    const n = Number(number);
    assert.equal(req.method, 'PUT');
    assert.equal(req.headers.cookie, undefined);
    assert.equal(task, n === 6 ? 'B' : 'A');
    const chunk = await body(req);
    assert.equal(checksum(chunk), req.headers['x-amz-checksum-sha256']);
    stored.set(n, chunk);
    puts.push([n, task]);
    res.setHeader('ETag', '"part' + n + '"');
    res.end();
  });
  const app = await listen(t, async (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.url === '/module') {
      res.setHeader('Content-Type','text/javascript');
      return res.end(await readFile(new URL('../dist/index.js', import.meta.url)));
    }
    if (req.url === '/') return res.end('<!doctype html><title>Package test</title>');
    const action = req.url.split('/').pop();
    const fields = JSON.parse((await body(req)).toString());
    assert.equal(fields.implementation, 'rehydrate');
    actions.push(action);
    res.setHeader('Content-Type', 'application/json');
    if (action === 'start') {
      assert.equal(fields.size, bytes.length);
      upload.operationId = fields.requestId;
      res.setHeader('Set-Cookie','owner=fixture; HttpOnly; SameSite=Strict; Path=/');
      return res.end(JSON.stringify(upload));
    }
    if (action === 'resume') return res.end(JSON.stringify(req.headers.cookie ? {...upload, requestId:'session'} : null));
    assert.equal(req.headers.cookie, 'owner=fixture');
    assert.equal(fields.requestId, upload.operationId);
    assert.equal(fields.uploadId, upload.uploadId);
    assert.equal(fields.key, upload.key);
    if (action === 'sign') {
      const [n] = fields.partNumbers;
      if (n === 6 && req.url === '/api/sign') {
        res.writeHead(307, {Location: '/b/sign'});
        return res.end();
      }
      if (req.url === '/b/sign') {
        assert.equal(n, 6);
        assert.equal(req.headers.origin, app);
      }
      return res.end(JSON.stringify({urls:[{partNumber:n, url:storage + (n === 6 ? '/B/' : '/A/') + n,
        checksumSHA256:checksum(bytes.subarray((n-1)*3,n*3))}]}));
    }
    if (action === 'checkpoint') {
      assert.equal(fields.partNumber, parts.length + 1);
      assert.equal(fields.etag, '"part' + fields.partNumber + '"');
      parts.push({partNumber:fields.partNumber, etag:fields.etag});
      return res.end('{}');
    }
    assert.equal(action, 'complete');
    assert.deepEqual(fields.parts, parts);
    res.end(JSON.stringify({key:upload.key}));
  });
  const browser = await engine.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  async function openTab() {
    const page = await context.newPage();
    await page.goto(app);
    await page.evaluate(async data => {
      const {default: Uploader} = await import('/module');
      window.uploader = new Uploader();
      let rejected = false;
      try { uploader.setup({endpoint:'https://elsewhere.invalid/upload'}); } catch (e) { rejected = e instanceof TypeError; }
      if (!rejected) throw Error('Expected a same-origin API');
      uploader.setup({endpoint:'/api', partSize:3});
      window.options = {name:'file', file:new Blob([new Uint8Array(data)])};
    }, [...bytes]);
    return page;
  }
  const first = await openTab();
  await first.evaluate(() => {
    void uploader.add({...options, onSaved(n) {
      if (n === 5) { document.title = 'Saved'; return new Promise(() => {}); }
    }});
  });
  await first.waitForFunction(() => document.title === 'Saved');
  assert.equal(parts.length, 5);
  await first.close();
  const second = await openTab();
  assert.equal(await second.evaluate(async () => {
    const saved = await uploader.findSaved();
    if (saved.parts.length !== 5) throw Error('Missing receipts');
    return uploader.add({...options, saved});
  }), upload.key);
  assert.deepEqual(puts, [[1,'A'],[2,'A'],[3,'A'],[4,'A'],[5,'A'],[6,'B']]);
  assert.equal(actions.filter(x => x === 'start').length, 1);
  assert.equal(actions.filter(x => x === 'complete').length, 1);
  assert.equal(checksum(Buffer.concat([...stored.values()])), checksum(bytes));
});
