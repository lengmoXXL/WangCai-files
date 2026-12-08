const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { clickFile, codeView, columnOf, columns, cursor, editorTab, emptyDirectory, entry, filesPanels, filesTab, focusedColumn, held, lists, machine, openFilesWorkspace, revealFile, shownPanel, waitForPath } = require('./files-ui.cjs');

test('a directory opens a column of its own, and a file is handed to the editor instead of being read here', { timeout: 180000 }, () => withWindow('wangcai-files', lists, async ({ home, page, errors }) => {
  mkdirSync(join(home, 'sub/empty'), { recursive: true });
  writeFileSync(join(home, 'sample.ts'), 'const first = 1;\n');
  writeFileSync(join(home, 'sub/inside.md'), '# Inside\n');
  await openFilesWorkspace(page);
  // The tab's root is the columns alone; the path bar sits inside them, above the columns.
  assert.deepEqual(await filesPanels(page).locator('.file-browser').evaluate((element) => [...element.children].map((child) => child.className)), ['file-columns']);
  const directory = columnOf(page, home);
  await entry(directory, 'sub/').click();
  const subColumn = columnOf(page, join(home, 'sub'));
  await subColumn.waitFor();
  await entry(subColumn, 'inside.md').waitFor();
  assert.equal(await columns(page).count(), 2, 'a directory below the workspace gets a column of its own');
  // A file is the editor's: the click opens its tab, and this panel keeps the columns it had.
  await entry(directory, 'sample.ts').click();
  await editorTab(page).waitFor();
  await codeView(shownPanel(page), 'const first = 1;').waitFor();
  await waitForPath(page, join(home, 'sample.ts'));
  assert.equal(await columns(page).count(), 2);
  await page.screenshot({ path: 'test/output/screenshots/files-editor.png' });
  // A file link lands in the editor too.
  await clickFile(page, { type: 'file', machine, path: join(home, 'sub/inside.md') });
  await codeView(shownPanel(page), '# Inside').waitFor();
  // A directory link is shown here, and one the panel is not showing yet is what proves it: a level below `sub` puts a
  // column of its own on screen.
  mkdirSync(join(home, 'sub/deep'));
  await clickFile(page, { type: 'directory', machine, path: join(home, 'sub/deep') });
  const deepColumn = columnOf(page, join(home, 'sub/deep'));
  await deepColumn.waitFor();
  assert.equal(await columns(page).count(), 3, 'the link opened a column the panel was not showing');
  // Nothing here reads a file, so a path that cannot be read is the editor's message to show; this panel stays on its
  // columns.
  writeFileSync(join(home, 'binary.bin'), Buffer.from([0, 1, 255, 2]));
  await clickFile(page, { type: 'file', machine, path: join(home, 'binary.bin') });
  await page.locator('.notification.error', { hasText: '暂不支持二进制' }).waitFor();
  assert.equal(await columns(page).count(), 3);
  // The editor has the sidebar at this point, so it is given back before a column is clicked again.
  await filesTab(page).click();
  await entry(subColumn, 'empty/').click();
  // The chain is now home, sub and empty, so the column of the sibling walked into before it is gone.
  await deepColumn.waitFor({ state: 'detached' });
  // An empty directory says so rather than showing nothing at all.
  await emptyDirectory(page).waitFor();
  await page.screenshot({ path: 'test/output/screenshots/files-columns.png' });
  assert.deepEqual(errors, []);
}));
test('a reveal seats the file it names, wherever the cursor was', { timeout: 180000 }, () => withWindow('wangcai-files-reveal', lists, async ({ home, page, errors }) => {
  mkdirSync(join(home, 'sub'), { recursive: true });
  writeFileSync(join(home, 'alpha.md'), 'a\n');
  writeFileSync(join(home, 'omega.md'), 'o\n');
  writeFileSync(join(home, 'sub/inside.md'), '# Inside\n');
  writeFileSync(join(home, 'sub/other.md'), '# Other\n');
  await openFilesWorkspace(page);
  const directory = columnOf(page, home);
  await entry(directory, 'omega.md').waitFor();
  await until(async () => (await cursor(page).count()) === 1);
  // The cursor starts on the first entry; a reveal of another file in the same column moves it onto that file.
  await revealFile(page, { type: 'file', machine, path: join(home, 'omega.md') });
  await until(async () => (await held(page))[0] === 'omega.md');
  // A reveal into another directory seats the file there once its column is read, not the column's first entry.
  await revealFile(page, { type: 'file', machine, path: join(home, 'sub/other.md') });
  await columnOf(page, join(home, 'sub')).waitFor();
  await until(async () => (await held(page))[0] === 'other.md');
  assert.deepEqual(await held(page), ['other.md', join(home, 'sub')]);
  // Moving off it and revealing it again seats it again.
  await page.keyboard.press('k');
  assert.deepEqual(await held(page), ['inside.md', join(home, 'sub')]);
  await revealFile(page, { type: 'file', machine, path: join(home, 'sub/other.md') });
  await until(async () => (await held(page))[0] === 'other.md');
  assert.deepEqual(errors, []);
}));
// The window's leader, which the editor's `<leader>gf` starts from: the press a person makes, not the event it sends.
const leader = 'Control+Space';

test('a reveal pressed in the editor leaves the keys in the column it seats, wherever files was', { timeout: 180000 }, () => withWindow('wangcai-files-reveal-keys', lists, async ({ home, page, errors }) => {
  mkdirSync(join(home, 'sub'), { recursive: true });
  mkdirSync(join(home, 'other'), { recursive: true });
  writeFileSync(join(home, 'alpha.md'), 'a\n');
  writeFileSync(join(home, 'omega.md'), 'o\n');
  writeFileSync(join(home, 'sub/inside.md'), '# Inside\n');
  writeFileSync(join(home, 'other/beta.md'), 'b\n');
  writeFileSync(join(home, 'other/gamma.md'), 'g\n');
  await openFilesWorkspace(page);
  const directory = columnOf(page, home);
  // The shell gives the panel the keys as it shows it, which can be before this panel has painted what it was asked
  // for, and a column that leaves the chain takes the focus with it. Each reveal below starts from somewhere else, so
  // every way the chain can change under the keys has its turn.
  const revealFromEditor = async (file) => {
    const cut = file.lastIndexOf('/');
    const name = file.slice(cut + 1);
    const parent = cut === -1 ? home : join(home, file.slice(0, cut));
    await clickFile(page, { type: 'file', machine, path: join(home, file) });
    await waitForPath(page, join(home, file));
    for (const key of [leader, 'g', 'f']) await page.keyboard.press(key);
    await until(async () => (await held(page))[0] === name);
    await until(async () => (await focusedColumn(page)) === parent);
  };
  const intoSub = async () => {
    await entry(directory, 'sub/').click();
    await until(async () => (await focusedColumn(page)) === join(home, 'sub'));
  };
  // A directory deeper than the file's, and one beside it: the column the keys are in leaves the chain. The shell's
  // handoff races the paint, so each is pressed three times: once can land the right way by luck.
  for (let round = 0; round < 3; round += 1) {
    await intoSub();
    await revealFromEditor('omega.md');
    await intoSub();
    await revealFromEditor('other/beta.md');
  }
  // The directory the file is already in.
  await page.keyboard.press('H');
  await until(async () => (await focusedColumn(page)) === home);
  await revealFromEditor('alpha.md');
  // An edit left in the column the reveal leaves, and a directory that is not above it: the tab reads where that
  // directory is before it paints the new chain, so the keys are handed to a column that is still to go.
  await intoSub();
  await page.keyboard.press('i');
  await page.keyboard.type('draft-');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '预览', exact: true }).waitFor();
  await revealFromEditor('other/beta.md');
  // The keys are in that column: a step moves its cursor, and no other column's.
  await page.keyboard.press('j');
  assert.deepEqual(await held(page), ['gamma.md', join(home, 'other')]);
  assert.deepEqual(errors, []);
}));
test('a directory link leaves the keys in the column it opens, though files was deeper', { timeout: 180000 }, () => withWindow('wangcai-files-link-keys', lists, async ({ home, page, errors }) => {
  mkdirSync(join(home, 'sub'), { recursive: true });
  mkdirSync(join(home, 'other'), { recursive: true });
  writeFileSync(join(home, 'alpha.md'), 'a\n');
  writeFileSync(join(home, 'sub/inside.md'), '# Inside\n');
  writeFileSync(join(home, 'other/beta.md'), 'b\n');
  await openFilesWorkspace(page);
  const directory = columnOf(page, home);
  // A link asks for what a reveal asks for, from the terminal rather than the editor, and the shell's handoff races
  // the paint just the same: three rounds, each starting with the keys in a column the link leaves, and the editor
  // busy with a file it has just taken.
  for (let round = 0; round < 3; round += 1) {
    await entry(directory, 'sub/').click();
    await until(async () => (await focusedColumn(page)) === join(home, 'sub'));
    await clickFile(page, { type: 'file', machine, path: join(home, 'alpha.md') });
    await waitForPath(page, join(home, 'alpha.md'));
    await clickFile(page, { type: 'directory', machine, path: join(home, 'other') });
    await until(async () => (await focusedColumn(page)) === join(home, 'other'));
    assert.deepEqual(await held(page), ['beta.md', join(home, 'other')]);
  }
  assert.deepEqual(errors, []);
}));
test('a failed column read keeps a retry cue and the cached listing', { timeout: 180000 }, () => withWindow('wangcai-files-read-failure', lists, async ({ home, page, errors }) => {
  mkdirSync(join(home, 'locked'));
  writeFileSync(join(home, 'locked/inside.md'), '# Inside\n');
  chmodSync(join(home, 'locked'), 0o000);
  try {
    await openFilesWorkspace(page);
    const directory = columnOf(page, home);
    await entry(directory, 'locked/').click();
    const locked = columnOf(page, join(home, 'locked'));
    const retry = locked.getByRole('button', { name: '读取失败，点击刷新重试' });
    // The failed column says so instead of going blank, and the cue outlives the corner card.
    await retry.waitFor();
    const card = page.locator('.notification.error');
    await card.first().waitFor();
    await card.first().waitFor({ state: 'detached', timeout: 8000 });
    await retry.waitFor();
    assert.equal(await card.count(), 0, 'the failed read is not attempted again in a loop');
    assert.equal(await locked.getByText('空目录', { exact: true }).count(), 0);
    // The cue is the retry: once the directory can be read again, a click fills the column.
    chmodSync(join(home, 'locked'), 0o755);
    await retry.dispatchEvent('click');
    await entry(locked, 'inside.md').waitFor();
    await retry.waitFor({ state: 'detached' });
    // A refresh that fails keeps the listing already on screen, with the cue beside it.
    chmodSync(join(home, 'locked'), 0o300);
    await until(() => retry.isVisible(), { act: () => writeFileSync(join(home, 'locked/trigger.txt'), 'trigger\n') });
    // The chmod alone can be the change the watch reports, so the file the retry looks for is written here either way.
    writeFileSync(join(home, 'locked/trigger.txt'), 'trigger\n');
    await entry(locked, 'inside.md').waitFor();
    chmodSync(join(home, 'locked'), 0o755);
    // The corner card can sit over the cue for its few seconds; the click goes to the cue either way.
    await retry.dispatchEvent('click');
    await entry(locked, 'trigger.txt').waitFor();
    await retry.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    chmodSync(join(home, 'locked'), 0o755);
  }
}));
