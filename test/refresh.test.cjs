const { test } = require('node:test');
const assert = require('node:assert/strict');
const { copyFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { columnOf, entry, openFilesWorkspace, refreshFiles, withHome } = require('./files-ui.cjs');

test('refresh recovers the workspace, coalesces changes and catches up after reconnecting', () =>
  withHome('wangcai-refresh', { workspaces: ['terminal-agent'], tabs: [{ id: 'files', directory: 'files' }] }, async ({ home, open }) => {
    // Exercise the normal IPC error format with controllable directory replies.
    const directory = join(home, '.config/wangcai/files');
    mkdirSync(directory);
    for (const file of ['ui.js', 'ui.css']) copyFileSync(join(__dirname, '..', file), join(directory, file));
    writeFileSync(join(directory, 'main.cjs'), `
      exports.config = require(${JSON.stringify(require.resolve('../main.cjs'))}).config;
      exports.activate = ({ ui }) => {
        let online = false, holder, release, holdChild;
        let name = 'initial.txt';
        let gitTimeouts = 0;
        const gitReplies = [];
        let holdGit = false;
        const reads = { '/work': 0, '/work/sub': 0 };
        ui.handle('resolve', ({ machine }) => {
          if (!online) throw new Error('路径不存在: /work/ECONNRESET');
          return { machine, type: 'directory', path: '/work' };
        });
        ui.handle('watch', request => { if (request.paths.length) holder = request.holder; });
        ui.handle('git-timeouts', count => { gitTimeouts = count; });
        ui.handle('hold-git', () => { holdGit = true; });
        ui.handle('pending-git', () => gitReplies.length);
        ui.handle('release-git', mark => gitReplies.shift()(mark));
        ui.handle('git-changed', () => ui.publish('changed', { holder, path: '/work/.git' }));
        ui.handle('git-status', async () => {
          if (gitTimeouts > 0) {
            gitTimeouts--;
            throw new Error('exec timed out; it was not retried.');
          }
          const mark = holdGit ? await new Promise(resolve => gitReplies.push(resolve)) : 'M';
          return { root: '/work', states: { [name]: mark } };
        });
        ui.handle('transfer-status', () => null);
        ui.handle('list', async ({ path }) => {
          if (++reads[path] === 1) throw new Error(path === '/work' ? 'Connection lost; input was not replayed.' : 'read_directory timed out; it was not retried.');
          if (!online) throw new Error('Machine is not connected.');
          const entries = [{ name, isDirectory: false }];
          if (path === '/work') entries.unshift({ name: 'sub', isDirectory: true });
          else if (holdChild) {
            holdChild = false;
            await new Promise(resolve => { release = resolve; });
          }
          return { identity: path, entries };
        });
        ui.handle('online', value => { online = value; });
        ui.handle('hold', file => { name = file; holdChild = true; });
        ui.handle('reads', () => reads);
        ui.handle('burst', () => {
          name = 'changed.txt';
          holdChild = true;
          for (let i = 0; i < 10; i++) ui.publish('changed', { holder, path: '/work/sub' });
        });
        ui.handle('release', () => release());
        ui.handle('reconnect', file => { online = true; name = file; ui.publish('changed', { holder }); });
      };
    `);
    const { page } = await open();
    const request = (method, data) => page.evaluate(([method, data]) => window.wangcai.call('request', 'files', method, data), [method, data]);
    await openFilesWorkspace(page);
    const refresh = refreshFiles(page);
    const error = page.locator('.notification.error');
    await error.filter({ hasText: '工作区解析失败' }).filter({ hasText: '/work/ECONNRESET' }).waitFor();
    assert.equal(await page.getByText(/点击刷新重试/).count(), 0);
    await request('online', true);
    await refresh.click();
    const parent = columnOf(page, '/work');
    const child = columnOf(page, '/work/sub');
    await entry(parent, 'sub/').click();
    await entry(child, 'initial.txt').waitFor();
    assert.deepEqual(await request('reads'), { '/work': 2, '/work/sub': 2 });
    assert.equal(await error.filter({ hasText: /超时|断开/ }).count(), 0);

    await request('git-timeouts', 1);
    await request('hold', 'manual.txt');
    await refresh.click();
    await entry(parent, 'manual.txt').and(page.locator('[data-git=M]')).waitFor();
    assert.equal(await error.filter({ hasText: '超时' }).count(), 0);
    await entry(child, 'initial.txt').waitFor();
    assert.equal(await refresh.isDisabled(), true);
    await request('burst');
    await request('release');
    // Even while a follow-up read is pending, refresh must stay available for the other columns.
    await until(async () => (await request('reads'))['/work/sub'] === 4);
    await until(() => refresh.isEnabled());
    await request('release');
    await entry(child, 'changed.txt').waitFor();
    assert.deepEqual(await request('reads'), { '/work': 3, '/work/sub': 4 });

    await request('online', false);
    await refresh.click();
    const disconnected = error.filter({ hasText: '连接已断开' });
    await disconnected.waitFor();
    await until(() => refresh.isEnabled());
    assert.equal(await disconnected.count(), 1);
    assert.deepEqual(await request('reads'), { '/work': 6, '/work/sub': 7 });
    await entry(parent, 'manual.txt').waitFor();
    await entry(child, 'changed.txt').waitFor();
    await request('reconnect', 'restored.txt');
    await entry(parent, 'restored.txt').waitFor();
    await entry(child, 'restored.txt').waitFor();

    // A pre-reconnect reply arriving last must not replace the new snapshot.
    await request('hold', 'stale.txt');
    await refresh.click();
    await entry(parent, 'stale.txt').waitFor();
    await request('reconnect', 'latest.txt');
    const latest = entry(child, 'latest.txt');
    await latest.waitFor();
    await request('release');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await latest.count(), 1);

    const marked = entry(parent, 'latest.txt');
    await marked.and(page.locator('[data-git=M]')).waitFor();
    await request('git-timeouts', 2);
    await refresh.click();
    await error.filter({ hasText: '请求超时' }).waitFor();
    assert.equal(await marked.getAttribute('data-git'), 'M');

    // A change arriving during a slow Git read queues another snapshot without hiding this one.
    await request('hold-git');
    await refresh.click();
    await until(async () => (await request('pending-git')) === 1);
    await request('git-changed');
    await request('git-changed');
    await refresh.click();
    assert.equal(await request('pending-git'), 1);
    await request('release-git', 'A');
    await marked.and(page.locator('[data-git=A]')).waitFor();
    await until(async () => (await request('pending-git')) === 1);
    await request('release-git', 'M');
    await marked.and(page.locator('[data-git=M]')).waitFor();
  }));
