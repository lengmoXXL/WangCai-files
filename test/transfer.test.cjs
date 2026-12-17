const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { closeSync, createReadStream, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, truncateSync, writeFileSync, writeSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { until, withHome } = require('@lengmoxxl/wangcai-testkit');
const { columnOf, createWorkspace, entry, lists, openFilesWorkspace, searchField, shownPanel } = require('./files-ui.cjs');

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

test('a large download reports progress and saves without replacing an existing file', { timeout: 180000 },
  () => withHome('wangcai-large-download', lists, async ({ home, open }) => {
    const source = join(home, 'sample.bin');
    const downloads = join(home, 'Downloads');
    const original = join(downloads, 'sample.bin');
    const saved = join(downloads, 'sample-1.bin');
    writeFixture(source);
    mkdirSync(downloads);
    writeFileSync(original, 'keep');
    const { desktop, page } = await open();
    await holdAfterFirstBlock(desktop, source);
    await openFilesWorkspace(page);
    await select(page, columnOf(page, home), 'sample.bin');
    await page.keyboard.press('D');
    await page.waitForFunction(() => document.querySelector('progress[aria-label="下载进度"]')?.value > 0);
    const progress = page.getByRole('progressbar', { name: '下载进度' });
    assert.ok(await progress.evaluate(element => element.value < element.max));
    assert.equal(existsSync(saved), false);
    await page.keyboard.press('D');
    await page.locator('.notification.warn', { hasText: '正在传输一个文件' }).waitFor();
    await desktop.evaluate(() => globalThis.releaseTransferRead());

    const done = page.getByRole('status').filter({ hasText: '下载完成' });
    await done.getByText('sample-1.bin', { exact: true }).waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.equal(await done.getByText('→ Downloads').getAttribute('title'), downloads);
    assert.equal(await digest(saved), await digest(source));
    assert.equal(readFileSync(original, 'utf8'), 'keep');
    assert.deepEqual(readdirSync(downloads).sort(), ['sample-1.bin', 'sample.bin']);
  }));

test('the transfer bar belongs to the workspace that started it and takes one line', { timeout: 180000 },
  () => withHome('wangcai-transfer-workspace', lists, async ({ home, open }) => {
    const source = join(home, 'sample.bin');
    writeFixture(source);
    const { desktop, page } = await open();
    await holdAfterFirstBlock(desktop, source);
    await openFilesWorkspace(page);
    await select(page, columnOf(page, home), 'sample.bin');
    await page.keyboard.press('D');
    await page.waitForFunction(() => document.querySelector('progress[aria-label="下载进度"]')?.value > 0);
    const bar = shownPanel(page).locator('.file-transfer');
    // One line of text, with the progress riding the bottom edge rather than taking a row of its own.
    const shape = await bar.evaluate((element) => {
      const line = element.querySelector('span').getBoundingClientRect();
      const progress = element.querySelector('progress').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return { height: box.height, line: line.height, atBottom: Math.abs(progress.bottom - box.bottom) < 1 };
    });
    assert.ok(shape.height < shape.line * 2, `the bar takes one line, not ${shape.height}px`);
    assert.ok(shape.atBottom, 'the progress rides the bottom edge');
    // Another workspace draws nothing of it.
    await createWorkspace(page);
    await page.evaluate(() => window.wangcai.call('publish', 'core:show-view', { plugin: 'files' }, 'window'));
    await shownPanel(page).locator('.file-column').first().waitFor();
    assert.equal(await shownPanel(page).locator('.file-transfer').count(), 0);
    // Back in the workspace that started it, the transfer is still going.
    await page.getByRole('tablist', { name: '工作区', exact: true }).getByRole('tab').first().click();
    await bar.waitFor();
    await desktop.evaluate(() => globalThis.releaseTransferRead());
    const done = shownPanel(page).getByRole('status').filter({ hasText: '下载完成' });
    await done.getByText('sample.bin', { exact: true }).waitFor();
    await bar.waitFor({ state: 'detached' });
  }));

test('clipboard uploads text and a large file into the focused column', { timeout: 180000 },
  () => withHome('wangcai-upload', lists, async ({ home, open }) => {
    const target = join(home, 'target');
    mkdirSync(join(target, 'sub'), { recursive: true });
    const source = join(home, 'large clipboard.bin');
    writeFixture(source);
    const { desktop, page } = await open();
    await desktop.evaluate(({ clipboard }) => {
      clipboard.readBuffer = () => Buffer.alloc(0);
      clipboard.readImage = () => ({ isEmpty: () => true });
      clipboard.readText = () => '测试文本\n';
    });
    await openFilesWorkspace(page);
    await entry(columnOf(page, home), 'target/').click();
    await select(page, columnOf(page, target), 'sub/');
    await page.keyboard.press('Meta+v');
    const uploaded = page.getByRole('status').filter({ hasText: '上传完成' });
    await uploaded.waitFor();
    const [name] = readdirSync(target).filter((item) => item !== 'sub');
    assert.match(name, /^clipboard-[a-f0-9]{8}\.txt$/);
    assert.equal(await uploaded.getByText(name, { exact: true }).count(), 1);
    assert.equal(readFileSync(join(target, name), 'utf8'), '测试文本\n');
    await desktop.evaluate(({ clipboard }, url) => {
      clipboard.readBuffer = (format) => format === 'public.file-url' ? Buffer.from(url) : Buffer.alloc(0);
    }, pathToFileURL(source).href);
    await holdAfterFirstBlock(desktop, source);
    await page.keyboard.press('Meta+v');
    await page.waitForFunction(() => document.querySelector('progress[aria-label="上传进度"]')?.value > 0);
    const sent = await page.getByRole('progressbar', { name: '上传进度' }).evaluate((element) => element.value);
    assert.ok(sent > 0 && sent < size);
    assert.equal(await page.locator('.file-transfer-target').getAttribute('title'), target);
    assert.equal(existsSync(join(target, 'large clipboard.bin')), false);
    await desktop.evaluate(() => globalThis.releaseTransferRead());
    await uploaded.getByText('large clipboard.bin', { exact: true }).waitFor();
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

  const warning = page.locator('.notification.error', { hasText: '请复制一个文件' });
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
  await page.locator('.file-transfer').waitFor({ state: 'detached', timeout: 6000 });
}));

test('a failed large download cleans its temporary data and leaves the next download usable', { timeout: 180000 },
  () => withHome('wangcai-failed-download', lists, async ({ home, open }) => {
    const source = join(home, 'sample.bin');
    const downloads = join(home, 'Downloads');
    writeFixture(source);
    writeFileSync(join(home, 'next.txt'), 'next download');

    const { desktop, page } = await open();
    await holdAfterFirstBlock(desktop, source);
    await openFilesWorkspace(page);
    const column = columnOf(page, home);
    await select(page, column, 'sample.bin');
    await page.keyboard.press('D');
    await page.waitForFunction(() => document.querySelector('progress[aria-label="下载进度"]')?.value > 0);
    truncateSync(source, 1024);
    await desktop.evaluate(() => globalThis.releaseTransferRead());
    await page.locator('.notification.error', { hasText: '源文件已变化，请重新传输' }).waitFor();
    assert.deepEqual(readdirSync(downloads), []);

    await select(page, column, 'next.txt');
    await page.keyboard.press('D');
    await page.getByRole('status').filter({ hasText: '下载完成' }).getByText('next.txt', { exact: true }).waitFor();
    assert.equal(readFileSync(join(downloads, 'next.txt'), 'utf8'), 'next download');
  }));

test('a leftover transfer record does not affect downloads', { timeout: 180000 },
  () => withHome('wangcai-bad-transfer-record', lists, async ({ home, open }) => {
    const state = join(home, '.local/share/wangcai/data/files/transfer');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'current.json'), JSON.stringify({
      id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', direction: 'download', machine: { id: 'local', name: '本机' },
      source: join(home, 'unfinished.txt'), destination: join(home, 'Downloads'), name: 'unfinished.txt', version: { size: 7 },
    }));
    writeFileSync(join(home, 'sample.txt'), 'new transfer');
    const { page } = await open();
    await openFilesWorkspace(page);
    assert.equal(await page.getByRole('alert').count(), 0);
    await select(page, columnOf(page, home), 'sample.txt');
    await page.keyboard.press('D');
    await page.getByRole('status').filter({ hasText: '下载完成' }).waitFor();
    assert.equal(readFileSync(join(home, 'Downloads', 'sample.txt'), 'utf8'), 'new transfer');
  }));

test('exclusive copy handles failure and retry when a destination rejects hard links', { timeout: 180000 },
  () => withHome('wangcai-no-hardlink', lists, async ({ home, open }) => {
    const downloads = join(home, 'Downloads');
    const saved = join(downloads, 'sample-1.bin');
    const source = join(home, 'sample.bin');
    mkdirSync(downloads);
    writeFixture(source);
    const original = join(downloads, 'sample.bin');
    writeFileSync(original, 'keep');
    const { desktop, page } = await open();
    await desktop.evaluate((_, saved) => {
      const fs = process.getBuiltinModule('node:fs/promises');
      const open = fs.open;
      fs.link = async () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); };
      fs.open = async (path, flags, ...args) => {
        const file = await open(path, flags, ...args);
        if (path !== saved || flags !== 'wx') return file;
        const write = file.write.bind(file);
        file.write = async (...args) => {
          if (args[3] > 0) {
            await new Promise(resolve => { globalThis.failSaving = resolve; });
            throw new Error('测试写入失败');
          }
          return write(...args);
        };
        return file;
      };
    }, saved);
    await openFilesWorkspace(page);
    await select(page, columnOf(page, home), 'sample.bin');
    await page.keyboard.press('D');
    await page.getByText('正在保存', { exact: true }).waitFor();
    assert.equal(await page.getByRole('progressbar', { name: '下载进度' }).getAttribute('value'), null);
    await until(() => desktop.evaluate(() => typeof globalThis.failSaving === 'function'));
    await desktop.evaluate(() => globalThis.failSaving());
    const alert = page.locator('.notification.error', { hasText: '测试写入失败' });
    assert.ok((await alert.innerText()).includes(saved));
    assert.deepEqual(readdirSync(downloads).sort(), ['sample-1.bin', 'sample.bin']);
    const partialSize = statSync(saved).size;
    assert.ok(partialSize > 0 && partialSize < size);
    const log = readFileSync(join(home, '.local/share/wangcai/logs/files.log'), 'utf8');
    assert.ok(log.includes('测试写入失败') && log.includes(saved), 'the failure is kept in the plugin log');

    await page.keyboard.press('D');
    await page.getByRole('status').getByText('sample-2.bin', { exact: true }).waitFor();
    assert.equal(await digest(join(downloads, 'sample-2.bin')), await digest(source));
    assert.equal(statSync(saved).size, partialSize);
    assert.equal(readFileSync(original, 'utf8'), 'keep');
    assert.deepEqual(readdirSync(downloads).sort(), ['sample-1.bin', 'sample-2.bin', 'sample.bin']);
  }));
