const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { columnOf, cursor, entry, held, lists, openFilesWorkspace, refreshFiles, shownPanel, withWindow } = require('./files-ui.cjs');

test('a file is copied into the local Downloads from the cursor key or the right-click menu', { timeout: 180000 }, () => withWindow('wangcai-download', lists, async ({ home, page, errors }) => {
  mkdirSync(join(home, 'sub'));
  writeFileSync(join(home, 'alpha.md'), 'a\n');
  writeFileSync(join(home, 'note.md'), '# Note\n');
  await openFilesWorkspace(page);
  const directory = columnOf(page, home);
  await entry(directory, 'note.md').waitFor();
  const downloads = join(home, 'Downloads');
  const done = page.getByRole('status').filter({ hasText: '下载完成' });
  const content = (name) => readFileSync(join(downloads, name), 'utf8');
  // The cursor starts on the deepest column's first entry, which is the directory here, and a directory is not downloaded.
  await until(async () => (await cursor(page).count()) === 1);
  assert.deepEqual(await held(page), ['.config/', home]);
  await page.keyboard.press('D');
  await page.keyboard.press('j');
  await page.keyboard.press('G');
  assert.deepEqual(await held(page), ['note.md', home]);
  await page.keyboard.press('D');
  await done.getByText('note.md', { exact: true }).waitFor();
  assert.equal(content('note.md'), '# Note\n');
  assert.deepEqual(readdirSync(downloads).sort(), ['note.md'], 'the directory under the cursor copied nothing');
  // The name a download lands under is free by being numbered, so the file already there is left as it was.
  await page.keyboard.press('D');
  await done.getByText('note-1.md', { exact: true }).waitFor();
  assert.equal(content('note-1.md'), '# Note\n');
  assert.deepEqual(readdirSync(downloads).sort(), ['note-1.md', 'note.md']);
  assert.equal(content('note.md'), '# Note\n');
  // Creating Downloads inserts a row above alpha.md. Wait for that listing before measuring the block cursor.
  await entry(directory, 'Downloads/').waitFor();
  // A right-click holds the row it landed on and offers the same download.
  await entry(directory, 'alpha.md').click({ button: 'right' });
  const menu = page.getByRole('menu');
  await menu.waitFor();
  await refreshFiles(page).click();
  await menu.waitFor({ state: 'detached' });
  await entry(directory, 'alpha.md').click({ button: 'right' });
  await menu.waitFor();
  assert.deepEqual(await held(page), ['alpha.md', home]);
  await page.screenshot({ path: 'test/output/screenshots/file-menu.png' });
  await menu.getByRole('menuitem', { name: '下载到 Downloads' }).click();
  await done.getByText('alpha.md', { exact: true }).waitFor();
  assert.equal(content('alpha.md'), 'a\n');
  await menu.waitFor({ state: 'detached' });
  // A directory has nothing to take out of the machine, so its right-click opens no menu.
  await page.keyboard.press('Escape');
  await entry(directory, 'sub/').click({ button: 'right' });
  await page.waitForTimeout(200);
  assert.equal(await page.getByRole('menu').count(), 0);
  const longName = `${'a'.repeat(251)}.txt`;
  const numbered = `${'a'.repeat(249)}-1.txt`;
  writeFileSync(join(home, longName), 'long name');
  writeFileSync(join(downloads, longName), 'keep this');
  await entry(directory, longName).click({ button: 'right', position: { x: 24, y: 6 } });
  await menu.getByRole('menuitem', { name: '下载到 Downloads' }).click();
  await done.getByText(numbered, { exact: true }).waitFor();
  assert.equal(content(numbered), 'long name');
  assert.equal(content(longName), 'keep this');
  // The finished bar goes away on its own rather than staying under the columns.
  await page.locator('.file-transfer').waitFor({ state: 'detached' });
  assert.deepEqual(await shownPanel(page).getByRole('alert').count(), 0, 'a download that worked says so rather than alarming');
  assert.deepEqual(errors, []);
}));
