import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'rehydrate-consumer-'));
try {
  const [pack] = JSON.parse(execFileSync('npm', ['pack','--json','--pack-destination',dir], {encoding:'utf8'}));
  assert.deepEqual(pack.files.map(f => f.path).sort(), ['LICENSE','README.md','dist/index.d.ts','dist/index.js','package.json']);
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install','--ignore-scripts','--offline','--no-audit','--no-fund',join(dir, pack.filename)], {cwd:dir});
  execFileSync(process.execPath, ['--input-type=module','-e',
    'import Uploader from "@sublimate-demo/rehydrate"; new Uploader().setup({endpoint:"/api"});'], {cwd:dir});
  console.log('Packed public entry point installed and loaded in an isolated consumer.');
} finally { rmSync(dir, {recursive:true, force:true}); }
