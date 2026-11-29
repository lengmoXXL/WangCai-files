import { posix } from 'node:path';
import { workspaceAlias, type MachineConnection } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { directoryIdentity, editDirectory, knownDirectoryPath, prepareDirectoryChanges } from './directory-edit';
import { machineKey, type DirectoryEditBinding, type DirectoryEditDirectory, type DirectoryEditPreview, type DirectoryEditRequest, type DirectoryEditResult, type DirectoryEditSnapshot, type FileClick, type GitLetter, type GitStatus } from './shared';
import { createTransfers } from './transfer';

export const keys = { '<leader>f': { global: true, insert: true, desc: '打开文件视图', event: 'core:show-view', data: { plugin: 'files' } } };

// Fields this plugin takes from init.ts.
export const config = {
  font: {
    family: { type: 'string', default: 'Menlo, monospace' },
  },
};

// `git status --porcelain=v2 -z`, read the way VS Code paints a change: one badge per path, and the working tree's
// side winning over the index's, so a file staged and edited again reads as modified rather than added.
function readStatus(stdout: string): Record<string, GitLetter> {
  const states: Record<string, GitLetter> = {};
  const fields = stdout.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.startsWith('? ')) states[field.slice(2)] = 'U';
    // An unmerged path is a conflict whatever its two sides say.
    else if (field.startsWith('u ')) states[field.split(' ').slice(10).join(' ')] = '!';
    else if (field[0] === '1' || field[0] === '2') {
      const parts = field.split(' ');
      const [index, worktree] = parts[1];
      const path = parts.slice(field[0] === '1' ? 8 : 9).join(' ');
      // A rename's record is followed by the path it came from, which is a field of its own in this format.
      if (field[0] === '2') i++;
      states[path] = (worktree === '.' ? index : worktree) as GitLetter;
    }
  }
  return states;
}

// A git run over a connection, with the index lock off so reading never takes the lock a writer wants.
const git = (connection: MachineConnection, cwd: string, args: string[]) =>
  connection.subprocess.exec('git', args, { cwd, env: { GIT_OPTIONAL_LOCKS: '0' } });

export async function activate(context: MainContext) {
  const pending = new Set<AbortController>();
  const releases = new Set<() => void>();

  // A watch keeps its reference to the machine after the request returns.
  const withConnection = async <T>(machine: FileClick['machine'], body: (connection: MachineConnection, keep: () => () => void) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    const { signal } = controller;
    pending.add(controller);
    try {
      const connection = await new Promise<MachineConnection>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        // Core can join a connection already opening for another plugin.
        void context.connect(machine, signal).then((opened) => {
          if (signal.aborted) opened.disconnect();
          else resolve(opened);
        }, reject).finally(() => signal.removeEventListener('abort', abort));
      });
      // Core may return the same connection to multiple callers, each with its own reference.
      const release = () => { if (releases.delete(release)) connection.disconnect(); };
      releases.add(release);
      let kept = false;
      try {
        signal.throwIfAborted();
        return await body(connection, () => { kept = true; return release; });
      } finally {
        if (!kept) release();
      }
    } finally {
      pending.delete(controller);
    }
  };

  const transfers = await createTransfers(context, withConnection);
  const handlers = ['list', 'resolve'].map((method) => context.ui.handle(method, ({ machine, path, workspaceId, base, knownDirectories }: {
    machine: FileClick['machine']; path?: string; workspaceId?: string; base?: string; knownDirectories?: DirectoryEditBinding[];
  }) =>
    withConnection(machine, async (connection) => {
      if (method === 'resolve') {
        const target = path === undefined ? await context.request<string>(workspaceAlias, 'cwd', { workspaceId }) : posix.resolve(base!, path);
        const stat = await connection.fs.stat(target);
        if (!stat) throw new Error(`路径不存在: ${target}`);
        const resolved = stat.isDirectory && knownDirectories?.length ? await knownDirectoryPath(connection, target, knownDirectories) : target;
        return { type: stat.isDirectory ? 'directory' : 'file', machine, path: resolved };
      }
      const directory = path ?? await context.request<string>(workspaceAlias, 'cwd', { workspaceId });
      const identity = await directoryIdentity(connection, directory);
      const entries = await connection.fs.readDirectory(directory);
      const hidden = transfers.hiddenEntry(machine, directory);
      entries.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
      return { identity, entries: hidden ? entries.filter((entry) => entry.name !== hidden) : entries };
    })));

  const directoryOperations = new Map<string, Promise<unknown>>();
  const directoryDisposal = new AbortController();
  const activeDirectoryEdits = new Set<Promise<DirectoryEditResult>>();
  const inDirectoryOrder = async <Result>(machine: FileClick['machine'], run: (connection: MachineConnection) => Promise<Result>) => {
    const key = machineKey(machine);
    const next = (directoryOperations.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => {
      directoryDisposal.signal.throwIfAborted();
      return withConnection(machine, run);
    });
    directoryOperations.set(key, next);
    try { return await next; }
    finally { if (directoryOperations.get(key) === next) directoryOperations.delete(key); }
  };
  handlers.push(context.ui.handle('preview-directory', async ({ machine, path, changes, bindings }: DirectoryEditRequest): Promise<DirectoryEditPreview> => {
    if (!posix.isAbsolute(path)) throw new Error('目录路径必须是绝对路径');
    try {
      const { steps, directoryStamp } = await inDirectoryOrder(machine, (connection) => prepareDirectoryChanges(connection, posix.resolve(path), changes, { bindings }));
      return { steps: steps.map(({ change }) => change), directoryStamp };
    } catch (error) {
      return { problem: error instanceof Error ? error.message : String(error) };
    }
  }));
  handlers.push(context.ui.handle('edit-directory', async ({ machine, path, changes, bindings, reviewed, directories }: DirectoryEditRequest & { reviewed: DirectoryEditSnapshot; directories: DirectoryEditDirectory[] }): Promise<DirectoryEditResult> => {
    if (!posix.isAbsolute(path)) throw new Error('目录路径必须是绝对路径');
    const cwd = posix.resolve(path);
    try {
      return await inDirectoryOrder(machine, (connection) => {
        const edited = editDirectory(connection, cwd, changes, reviewed, directories, bindings, directoryDisposal.signal);
        activeDirectoryEdits.add(edited);
        return edited.finally(() => activeDirectoryEdits.delete(edited));
      });
    } catch (error) { return { applied: [], problem: error instanceof Error ? error.message : String(error) }; }
  }));

  // What git paints for the directory a picker shows: `status` answers with paths relative to the repository
  // root, so one reading covers the whole repository rather than just the directory asked about.
  handlers.push(context.ui.handle('git-status', ({ machine, path }: { machine: FileClick['machine']; path: string }) =>
    withConnection(machine, async (connection): Promise<GitStatus | null> => {
      try {
        const top = await git(connection, path, ['rev-parse', '--show-toplevel']);
        if (top.code !== 0) return null;
        const root = Buffer.from(top.stdout).toString('utf8').trim();
        const status = await git(connection, path, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
        if (status.code !== 0) return null;
        return { root, states: readStatus(Buffer.from(status.stdout).toString('utf8')) };
      } catch {
        // A machine without git, or a directory the command cannot run in, is just a picker with no marks.
        return null;
      }
    })));
  for (const direction of ['download', 'upload'] as const) {
    handlers.push(context.ui.handle(direction, ({ machine, path }: { machine: FileClick['machine']; path: string }) =>
      transfers.start(direction, machine, path)));
  }
  handlers.push(
    context.ui.handle('transfer-status', transfers.status),
    context.ui.handle('transfer-pause', transfers.pause),
    context.ui.handle('transfer-resume', transfers.resume),
    context.ui.handle('transfer-discard', transfers.discard),
  );

  // One watch set per tab: the window keeps a tab per workspace, and a tab that stops showing something must not stop
  // another tab's watch.
  const watchers = new Map<string, { key: string; close: () => void }>();
  const asked = new Map<string, string>();
  handlers.push(context.ui.handle('watch', async ({ holder, machine, paths }: { holder: string; machine: FileClick['machine']; paths: string[] }) => {
    const key = `${machineKey(machine)}|${JSON.stringify(paths)}`;
    asked.set(holder, key);
    const previous = watchers.get(holder);
    if (previous?.key === key) return;
    // What this tab watched before is given up, since it is about to watch what it shows now.
    if (previous) {
      previous.close();
      watchers.delete(holder);
    }
    if (!paths.length) return;
    await withConnection(machine, async (connection, keep) => {
      // A path that cannot be watched is skipped, so one bad path does not cost the others their watch.
      const closes = (await Promise.all(paths.map((path) =>
        connection.fs.watch(path, {}, () => context.ui.publish('changed', path)).catch(() => undefined))))
        .filter((close): close is () => void => close !== undefined);
      // A later request from the same tab took the set over while this one was connecting.
      if (asked.get(holder) !== key || !closes.length || watchers.has(holder)) {
        for (const close of closes) close();
        return;
      }
      const release = keep();
      watchers.set(holder, { key, close: () => {
        for (const close of closes) close();
        release();
      } });
    });
  }));

  return async () => {
    directoryDisposal.abort(new Error('文件插件已关闭'));
    for (const remove of handlers) remove();
    asked.clear();
    const settling = transfers.dispose();
    for (const controller of pending) controller.abort();
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
    await Promise.allSettled(activeDirectoryEdits);
    for (const release of releases) release();
    await settling;
  };
}
