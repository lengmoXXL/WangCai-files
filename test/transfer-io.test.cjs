const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const { mkdtemp, readFile, rm, stat, writeFile } = fs;
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const compiled = new Module('transfer-io-test.cjs');
compiled._compile(buildSync({
  entryPoints: [join(__dirname, '..', 'transfer-io.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
}).outputFiles[0].text, 'transfer-io-test.cjs');
const { blockSize, localStorage, remoteStorage } = compiled.exports;

test('local fallback reports the target path and preserves the first error on close failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wangcai-copy-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const target = join(root, 'close-failed');
  const partial = join(root, 'write-failed');
  const data = Buffer.from('contents');
  const { signal } = new AbortController();
  await writeFile(source, data);
  const open = fs.open;
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); });
  t.mock.method(fs, 'open', async (path, flags, ...args) => {
    const file = await open(path, flags, ...args);
    if (flags !== 'wx') return file;
    const close = file.close.bind(file);
    file.close = async () => { await close(); throw new Error('close failed'); };
    if (path === partial) file.write = async () => { throw new Error('write failed'); };
    return file;
  });
  await assert.rejects(localStorage.publish(source, target, data.length, signal),
    error => error.message === `close failed。目标可能留有未完成的文件 ${target}`);
  await assert.rejects(localStorage.publish(source, partial, data.length, signal),
    error => error.message === `write failed。目标可能留有未完成的文件 ${partial}`);
  assert.deepEqual(await readFile(target), data);
  assert.equal((await stat(partial)).size, 0);
});

test('remote transfers identify uncertain paths and can retry without overwriting them', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wangcai-remote-transfer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, 'stage');
  const source = join(stage, 'data');
  const target = join(root, 'sample');
  const retry = join(root, 'sample-1');
  const { signal } = new AbortController();
  let loseMkdir = true;
  let losePublication = true;
  const storage = remoteStorage({
    fs: { writeFile },
    subprocess: { exec(program, args, { cwd, env }) {
      if (program === '/bin/sh') {
        args[1] = args[1].replace('/usr/bin/osascript -l JavaScript -e "$3" "$1" "$2"', 'false')
          .replace('ln -T -- "$1" "$2"', 'false');
      }
      return new Promise((resolve, reject) => {
        execFile(program, args, { cwd, env: { ...process.env, ...env }, encoding: 'buffer' }, (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') return reject(error);
          const code = error?.code ?? 0;
          if (program === 'mkdir' && code === 0 && loseMkdir) {
            loseMkdir = false;
            return reject(new Error('Connection lost after mkdir'));
          }
          if (program === '/bin/sh' && code === 4 && losePublication) {
            losePublication = false;
            return reject(new Error('Connection lost after reserving target'));
          }
          resolve({ code, stdout, stderr });
        });
      });
    } },
  });

  await assert.rejects(storage.prepare(stage), error => error.message.includes(`远端可能留有临时目录 ${stage}`));
  assert.ok((await stat(stage)).isDirectory());
  await assert.rejects(storage.prepare(stage), error => !error.message.includes('可能留有临时目录'));
  await storage.clean(stage);
  await storage.prepare(stage);

  const data = Buffer.alloc(blockSize + 19, 42);
  await storage.write(source, 0, data.subarray(0, blockSize));
  await storage.write(source, blockSize, data.subarray(blockSize));
  await assert.rejects(storage.publish(source, target, data.length, signal), error => error.message.includes(`无法确认远端保存结果 ${target}`));
  assert.equal((await stat(target)).size, 0);

  assert.equal(await storage.publish(source, target, data.length, signal), false);
  assert.equal(await storage.publish(source, retry, data.length, signal), true);
  await storage.clean(stage);
  assert.equal((await stat(target)).size, 0);
  assert.deepEqual(await readFile(retry), data);
});
