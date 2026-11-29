const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { closeSync, createReadStream, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, writeSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { until, withHome } = require('@lengmoxxl/wangcai-testkit');
const { columnOf, entry, lists, openFilesWorkspace, searchField } = require('./files-ui.cjs');

const size = 64 * 1024 * 1024 + 19;
function writeFixture(path) {
  const file = openSync(path, 'wx');
  try {
    ftruncateSync(file, size);
    for (const position of [0, 16 * 1024 * 1024, size - 16]) writeSync(file, String(position), position);
  } finally {
    closeSync(file);
  }
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest('hex');
}

async function select(page, column, name) {
  await entry(column, name).waitFor();
  await page.keyboard.press('/');
  await searchField(page).fill(name);
  await page.keyboard.press('Enter');
  await searchField(page).waitFor({ state: 'detached' });
}

const holdAfterFirstBlock = (desktop, source) => desktop.evaluate((_, source) => {
  const fs = process.getBuiltinModule('node:fs/promises');
  const open = fs.open;
  let reads = 0;
  const hold = new Promise(resolve => { globalThis.releaseTransferRead = resolve; });
  fs.open = async (path, flags, ...args) => {
    if (path === source && ++reads === 2) await hold;
    return open(path, flags, ...args);
  };
}, source);

async function reopenAfterCrash({ desktop, close }, open) {
  const app = desktop.process();
  const exited = once(app, 'exit');
  app.kill('SIGKILL');
  await exited;
  await close();
  const { page } = await open();
  await page.locator('.workspaces').waitFor();
  await page.keyboard.press('Control+Space');
  await page.keyboard.press('f');
  return page;
}

test('a large download resumes without overwrites or duplicates after a lost save reply', { timeout: 180000 },
  () => withHome('wangcai-large-download', lists, async ({ home, open }) => {
    const source = join(home, 'sample.bin');
    writeFixture(source);
    const first = await open();
    const { desktop, page } = first;
    await holdAfterFirstBlock(desktop, source);
    await openFilesWorkspace(page);
    await select(page, columnOf(page, home), 'sample.bin');
    await page.keyboard.press('D');
    const progress = page.getByRole('progressbar', { name: '下载进度' });
    await page.waitForFunction(() => document.querySelector('progress[aria-label="下载进度"]')?.value > 0);
    await page.keyboard.press('/');
    await searchField(page).fill('sample');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '暂停');
    await page.keyboard.press('Enter');
    await page.getByText('正在暂停下载', { exact: true }).waitFor();
    await desktop.evaluate(() => globalThis.releaseTransferRead());
    const resume = page.getByRole('button', { name: '继续', exact: true });
    await resume.waitFor();
    assert.equal(await resume.evaluate(button => button === document.activeElement), true);
    const paused = await progress.evaluate((element) => element.value);
    assert.ok(paused > 0 && paused < size);
    const downloads = join(home, 'Downloads');
    assert.equal(existsSync(join(downloads, 'sample.bin')), false);
    await page.keyboard.press('Escape');
    assert.equal(await searchField(page).evaluate(input => input === document.activeElement), true);
    await page.keyboard.press('Escape');
    await searchField(page).waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement.closest('nav')?.getAttribute('aria-label')), home);
    const original = join(downloads, 'sample.bin');
    const saved = join(downloads, 'sample-1.bin');
    writeFileSync(original, 'keep');
    await desktop.evaluate((_, target) => {
      const fs = process.getBuiltinModule('node:fs/promises');
      const link = fs.link;
      fs.link = async (path, name) => {
        await link(path, name);
        if (name === target) await new Promise(() => {});
      };
    }, saved);
    await resume.press('Enter');
    await page.getByText('正在保存', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '暂停', exact: true }).count(), 0);
    await until(() => existsSync(saved));
    assert.equal(readFileSync(original, 'utf8'), 'keep');
    renameSync(original, join(downloads, 'existing.bin'));
    const recovered = await reopenAfterCrash(first, open);
    await recovered.getByRole('button', { name: '继续', exact: true }).press('Enter');
    const done = recovered.getByRole('status').filter({ hasText: '下载完成' });
    await done.getByText('sample-1.bin', { exact: true }).waitFor();
    assert.equal(await done.getByText('→ Downloads').getAttribute('title'), downloads);
    assert.equal(await recovered.evaluate(() => document.activeElement.closest('nav')?.getAttribute('aria-label')), home);
    assert.equal(await digest(saved), await digest(source));
    assert.deepEqual(readdirSync(downloads).sort(), ['existing.bin', 'sample-1.bin']);
  }));

test('clipboard uploads target the focused column and recover written bytes after an app crash', { timeout: 180000 },
  () => withHome('wangcai-upload', lists, async ({ home, open }) => {
    const target = join(home, 'target');
    mkdirSync(join(target, 'sub'), { recursive: true });
    const source = join(home, 'large clipboard.bin');
    writeFixture(source);
    const first = await open();
    await first.desktop.evaluate(({ clipboard }) => {
      clipboard.readBuffer = () => Buffer.alloc(0);
      clipboard.readImage = () => ({ isEmpty: () => true });
      clipboard.readText = () => '测试文本\n';
    });
    await openFilesWorkspace(first.page);
    await entry(columnOf(first.page, home), 'target/').click();
    await select(first.page, columnOf(first.page, target), 'sub/');
    await first.page.keyboard.press('Meta+v');
    const uploaded = first.page.getByRole('status').filter({ hasText: '上传完成' });
    await uploaded.waitFor();
    const [name] = readdirSync(target).filter((item) => item !== 'sub');
    assert.match(name, /^clipboard-[a-f0-9]{8}\.txt$/);
    assert.equal(await uploaded.getByText(name, { exact: true }).count(), 1);
    assert.equal(readFileSync(join(target, name), 'utf8'), '测试文本\n');
    await first.desktop.evaluate(({ clipboard }, url) => {
      clipboard.readBuffer = (format) => format === 'public.file-url' ? Buffer.from(url) : Buffer.alloc(0);
    }, pathToFileURL(source).href);
    await holdAfterFirstBlock(first.desktop, source);
    await first.page.keyboard.press('Meta+v');
    await first.page.waitForFunction(() => document.querySelector('progress[aria-label="上传进度"]')?.value > 0);
    const sent = await first.page.getByRole('progressbar', { name: '上传进度' }).evaluate((element) => element.value);
    assert.ok(sent > 0 && sent < size);
    await first.page.getByRole('button', { name: /→ .*target/ }).press('Enter');
    await first.page.getByText(target, { exact: true }).waitFor();
    assert.equal(existsSync(join(target, 'large clipboard.bin')), false);
    const page = await reopenAfterCrash(first, open);
    const resume = page.getByRole('button', { name: '继续', exact: true });
    await resume.waitFor();
    assert.equal(await page.getByRole('progressbar', { name: '上传进度' }).evaluate((element) => element.value), sent);
    await page.evaluate(() => {
      const off = window.wangcai.subscribe('files:transfer', (status) => {
        if (status?.phase === 'running') {
          window.resumeFrom = status.bytes;
          off();
        }
      });
    });
    await resume.click();
    await page.getByRole('status').filter({ hasText: '上传完成' }).waitFor();
    assert.equal(await page.evaluate(() => window.resumeFrom), sent);
    assert.equal(await digest(join(target, 'large clipboard.bin')), await digest(source));
    assert.deepEqual(readdirSync(target).sort(), [name, 'large clipboard.bin', 'sub']);
    assert.deepEqual(readdirSync(join(target, 'sub')), []);
  }));

test('clipboard upload keeps Finder files and accepts PNG while rejecting multiple files or a directory', {
  timeout: 180000, skip: process.platform !== 'darwin',
}, (t) => withHome('wangcai-finder-upload', lists, async ({ home, open }) => {
  const board = `wangcai-files-${randomUUID()}`;
  const clipboardURL = (kind, ...paths) => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
    ObjC.import('AppKit');
    function run([name, kind, ...paths]) {
      const board = $.NSPasteboard.pasteboardWithName(name);
      if (kind === 'release') { board.releaseGlobally; return; }
      board.clearContents;
      const urls = paths.map(path => {
        const url = $.NSURL.fileURLWithPath(path);
        return kind === 'reference' ? url.fileReferenceURL : url;
      });
      if (urls.length && !board.writeObjects($(urls))) throw Error('Could not write file URLs');
      return urls.length ? ObjC.unwrap(board.stringForType('public.file-url')) : '';
    }
  `, board, kind, ...paths], { encoding: 'utf8' }).trim();
  t.after(() => { clipboardURL('release'); });

  const target = join(home, 'target');
  mkdirSync(target);
  const name = '照片 # %.jpg';
  const jpeg = join(home, name);
  const text = join(home, 'notes.txt');
  writeFileSync(text, '普通文件 URL');
  const { desktop, page } = await open();
  const png = await desktop.evaluate(({ clipboard, nativeImage }, { board, jpeg }) => {
    // Redirect only the native file count to this test's system pasteboard.
    const { ChildProcess } = process.getBuiltinModule('node:child_process');
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function (options) {
      if (options.file === '/usr/bin/osascript') {
        const script = options.args.indexOf('-e') + 1;
        options.args[script] = options.args[script].replace(
          '$.NSPasteboard.generalPasteboard', `$.NSPasteboard.pasteboardWithName(${JSON.stringify(board)})`,
        );
      }
      return spawn.call(this, options);
    };
    const image = nativeImage.createFromBitmap(Buffer.from([40, 100, 200, 255]), { width: 1, height: 1 });
    process.getBuiltinModule('node:fs').writeFileSync(jpeg, image.toJPEG(90));
    clipboard.readBuffer = (format) => Buffer.from(format === 'public.file-url' ? globalThis.clipboardURL ?? '' : '');
    clipboard.readImage = () => image;
    clipboard.readText = () => '文字表示';
    return image.toPNG().toString('base64');
  }, { board, jpeg });
  const paste = async (url) => {
    await desktop.evaluate((_, url) => { globalThis.clipboardURL = url; }, url);
    await page.keyboard.press('Meta+v');
  };
  await openFilesWorkspace(page);
  await entry(columnOf(page, home), 'target/').click();
  await columnOf(page, target).locator('.cm-content').focus();
  const uploaded = page.getByRole('status').filter({ hasText: '上传完成' });
  const reference = clipboardURL('reference', jpeg);
  assert.match(reference, /^file:\/\/\/\.file\/id=/);
  await paste(reference);
  await uploaded.getByText(name, { exact: true }).waitFor();
  assert.deepEqual(readFileSync(join(target, name)), readFileSync(jpeg));

  await paste(clipboardURL('path', text));
  await uploaded.getByText('notes.txt', { exact: true }).waitFor();
  assert.deepEqual(readFileSync(join(target, 'notes.txt')), readFileSync(text));

  const warning = page.getByRole('alert').getByText('请复制一个文件', { exact: true });
  await paste(clipboardURL('reference', jpeg, text));
  await warning.waitFor();
  assert.deepEqual(readdirSync(target).sort(), ['notes.txt', name]);

  await paste(clipboardURL('path'));
  await warning.waitFor({ state: 'detached' });
  const savedImage = uploaded.getByText(/^clipboard-[a-f0-9]{8}\.png$/);
  const pngName = await savedImage.innerText();
  assert.deepEqual(readFileSync(join(target, pngName)), Buffer.from(png, 'base64'));

  await paste(clipboardURL('reference', target));
  await warning.waitFor();
  assert.deepEqual(readdirSync(target).sort(), [pngName, 'notes.txt', name]);
}));

test('discarding an offline upload lets the next transfer start', { timeout: 180000 },
  () => withHome('wangcai-offline-discard', lists, async ({ home, env, open }) => {
    const tools = join(home, 'bin');
    mkdirSync(tools);
    writeFileSync(join(tools, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o700 });
    env.PATH = `${tools}:${env.PATH}`;
    const state = join(home, '.local/share/wangcai/data/files/transfer');
    mkdirSync(state, { recursive: true });
    const id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const source = join(state, `${id}.source`);
    writeFileSync(source, 'waiting');
    writeFileSync(join(state, 'current.json'), JSON.stringify({
      id, direction: 'upload', machine: { id: 'remote', name: '远端', host: 'unreachable.invalid' },
      source, destination: '/project/target', name: 'notes.txt', version: { size: 7, stamp: 'saved' },
    }));
    writeFileSync(join(home, 'sample.txt'), 'next download');
    const { page } = await open();
    await openFilesWorkspace(page);
    await page.getByText(/继续时检查进度/).waitFor();
    assert.equal(existsSync(source), true);
    await page.getByRole('button', { name: '继续', exact: true }).press('Enter');
    await page.getByRole('alert').filter({ hasText: '无法连接远端机器，请检查连接' }).waitFor();
    await page.keyboard.press('Escape');
    await select(page, columnOf(page, home), 'sample.txt');
    await page.keyboard.press('D');
    await page.getByRole('alert').filter({ hasText: '请先继续或放弃当前传输' }).waitFor();
    await page.getByRole('button', { name: '放弃', exact: true }).press('Enter');
    await page.getByRole('status').filter({ hasText: '上传已放弃' }).waitFor();
    const alert = page.getByRole('alert').filter({ hasText: '远端可能留有临时目录' });
    assert.match(await alert.innerText(), new RegExp(`\\.wangcai-transfer-${id}`));
    assert.equal(existsSync(join(state, 'current.json')), false);
    assert.equal(existsSync(source), false);
    await page.keyboard.press('D');
    await page.getByRole('status').filter({ hasText: '下载完成' }).waitFor();
    assert.equal(readFileSync(join(home, 'Downloads', 'sample.txt'), 'utf8'), 'next download');
  }));

test('an unreadable transfer record leaves browsing and downloading usable', { timeout: 180000 },
  () => withHome('wangcai-bad-transfer-record', lists, async ({ home, open }) => {
    const state = join(home, '.local/share/wangcai/data/files/transfer');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'current.json'), '');
    const orphan = join(state, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.source');
    writeFileSync(orphan, 'orphaned clipboard text');
    writeFileSync(join(state, 'other.source'), 'keep');
    writeFileSync(join(home, 'sample.txt'), 'new transfer');
    const { page } = await open();
    await openFilesWorkspace(page);
    await page.getByRole('alert').filter({ hasText: '无法恢复上次传输记录' }).waitFor();
    assert.equal(existsSync(orphan), false);
    assert.equal(readFileSync(join(state, 'other.source'), 'utf8'), 'keep');
    await select(page, columnOf(page, home), 'sample.txt');
    await page.keyboard.press('D');
    await page.getByRole('status').filter({ hasText: '下载完成' }).waitFor();
    assert.equal(readFileSync(join(home, 'Downloads', 'sample.txt'), 'utf8'), 'new transfer');
  }));

test('an exclusive copy resumes from its reserved file when a destination rejects hard links', { timeout: 180000 },
  () => withHome('wangcai-no-hardlink', lists, async ({ home, open }) => {
    const downloads = join(home, 'Downloads');
    const saved = join(downloads, 'sample-1.bin');
    const source = join(home, 'sample.bin');
    mkdirSync(downloads);
    writeFixture(source);
    writeFixture(join(downloads, 'sample.bin'));
    const first = await open();
    await first.desktop.evaluate((_, saved) => {
      const fs = process.getBuiltinModule('node:fs/promises');
      const open = fs.open;
      fs.link = async () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); };
      fs.open = async (path, flags, ...args) => {
        const file = await open(path, flags, ...args);
        if (path !== saved || flags !== 'wx') return file;
        const write = file.write.bind(file);
        file.write = async (...args) => {
          if (args[3] > 0) await new Promise(() => {});
          return write(...args);
        };
        return file;
      };
    }, saved);
    await openFilesWorkspace(first.page);
    await select(first.page, columnOf(first.page, home), 'sample.bin');
    await first.page.keyboard.press('D');
    await until(() => existsSync(saved) && statSync(saved).size > 0);
    assert.ok(statSync(saved).size < size);
    const page = await reopenAfterCrash(first, open);
    const partial = openSync(saved, 'r+');
    try { writeSync(partial, 'changed partial data', 0); }
    finally { closeSync(partial); }
    await page.getByRole('button', { name: '继续', exact: true }).press('Enter');
    await page.getByRole('status').getByText('sample-1.bin', { exact: true }).waitFor();
    assert.equal(await digest(saved), await digest(source));
    assert.deepEqual(readdirSync(downloads).sort(), ['sample-1.bin', 'sample.bin']);
  }));
