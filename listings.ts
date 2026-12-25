import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { childOf, connectionFailure, containsPath, parentOf, type DirectoryListing, type FileClick, type GitLetter, type GitStatus } from './shared';

// Start at the common ancestor when the current directory is outside the workspace.
function chain(path: string, base: string) {
  const directories: string[] = [];
  for (let current = path; ; current = parentOf(current)) {
    directories.push(current);
    if (current === '/' || containsPath(current, base)) return directories.reverse();
  }
}

// A folder shows its most severe descendant, from conflicts to untracked files.
const gitRanks: Record<GitLetter, number> = { '!': 0, D: 1, M: 2, T: 3, A: 4, R: 5, C: 6, U: 7 };

function markFolders({ root, states }: GitStatus) {
  const marks = new Map<string, GitLetter>();
  for (const [path, letter] of Object.entries(states)) {
    const file = childOf(root, path);
    marks.set(file, letter);
    for (let directory = parentOf(file); directory.length > root.length; directory = parentOf(directory)) {
      const held = marks.get(directory);
      if (!held || gitRanks[letter] < gitRanks[held]) marks.set(directory, letter);
    }
  }
  return marks;
}

// Only retry reads. A lost acknowledgement of an edit can mean it already took effect.
export async function requestDirectory<T>(context: UiContext, method: 'resolve' | 'list' | 'watch' | 'git-status',
  target: { machine: FileClick['machine']; path?: string }, current: () => boolean) {
  for (let attempt = 0; current(); attempt++) {
    try {
      return await context.ui.request<T>(method, target);
    } catch (error) {
      if (!current()) return;
      const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
      const failure = connectionFailure(message);
      if (!failure) {
        const description = {
          resolve: '工作区解析失败',
          list: `读取目录失败 ${target.path}`,
          watch: '监听目录失败',
          'git-status': '读取 Git 状态失败',
        }[method];
        context.notify.error(`${description}\n${message}`);
        return;
      }
      const delay = (failure === 'timeout' ? [500] : [500, 1500])[attempt];
      if (delay === undefined) {
        context.notify.error(`${target.machine.name} ${failure === 'timeout' ? '请求超时' : '连接已断开'}，请稍后刷新`);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export function useListings(context: UiContext, directory: FileClick, base: string, workspace: string) {
  const { machine, path } = directory;
  const directories = useMemo(() => chain(path, base), [path, base]);
  const [columns, setColumns] = useState(() => new Map<string, DirectoryListing>());
  const [loading, setLoading] = useState(false);
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  // A busy directory can need back-to-back snapshots. Only its first read blocks the button.
  const reads = useRef(new Map<string, { initial: boolean; again: boolean } | null>());
  const updateLoading = () => setLoading([...reads.current.values()].some(read => read?.initial));
  // A refresh asked for while one is in flight runs once more, as long as it is still the current request.
  const repeat = async (pending: { again: boolean }, work: () => Promise<boolean>) => {
    do {
      pending.again = false;
      if (!await work()) return;
    } while (pending.again);
  };
  const read = useCallback(async (path: string) => {
    const active = reads.current.get(path);
    if (active) { active.again = true; return; }
    const pending = { initial: !reads.current.has(path), again: false };
    reads.current.set(path, pending);
    const current = () => reads.current.get(path) === pending;
    await repeat(pending, async () => {
      const listing = await requestDirectory<DirectoryListing>(context, 'list', { machine, path }, current);
      if (!current()) return false;
      if (listing) setColumns(previous => new Map(previous).set(path, listing));
      if (pending.initial) {
        pending.initial = false;
        updateLoading();
      }
      return true;
    });
    if (current()) reads.current.set(path, null);
  }, [context, machine]);

  useLayoutEffect(() => () => reads.current.clear(), []);
  useLayoutEffect(() => {
    // Keep the last listing editable on return, but refresh it after any gap in the watch.
    for (const path of reads.current.keys()) if (!directories.includes(path)) reads.current.delete(path);
    for (const path of directories) if (!reads.current.has(path)) void read(path);
    updateLoading();
  }, [directories, read, revision]);

  const [git, setGit] = useState<{ workspace: string; root: string; marks: Map<string, GitLetter> }>();
  const checking = useRef<{ again: boolean } | null>(null);
  const readMarks = useCallback(async () => {
    if (!workspace) return;
    if (checking.current) { checking.current.again = true; return; }
    const pending = { again: false };
    checking.current = pending;
    const current = () => checking.current === pending;
    await repeat(pending, async () => {
      const status = await requestDirectory<GitStatus | null>(context, 'git-status', { machine, path: workspace }, current);
      if (!current()) return false;
      if (status !== undefined) setGit({ workspace, root: status?.root ?? '', marks: status ? markFolders(status) : new Map() });
      return true;
    });
    if (current()) checking.current = null;
  }, [context, machine, workspace]);
  useLayoutEffect(() => () => { checking.current = null; }, [readMarks]);
  useEffect(() => { void readMarks(); }, [readMarks, directory, revision]);

  const refresh = useCallback((replaced?: Set<string>) => {
    if (replaced?.size) {
      const roots = [...replaced];
      setColumns(current => new Map([...current].filter(([path]) => !roots.some(root => containsPath(root, path)))));
    }
    // A move can change the chain itself. Read the columns after the new paths have rendered.
    reads.current.clear();
    reload();
  }, []);

  const status = git?.workspace === workspace ? git : undefined;
  const repository = status?.root ? childOf(status.root, '.git') : '';
  useEffect(() => {
    const holder = crypto.randomUUID();
    const paths = repository ? [...new Set([...directories, repository])] : directories;
    const off = context.ui.subscribe<{ holder: string; path?: string }>('changed', event => {
      if (event.holder !== holder) return;
      if (event.path === undefined) {
        checking.current = null;
        refresh();
        return;
      }
      void readMarks();
      if (directories.includes(event.path)) void read(event.path);
    });
    let alive = true;
    const watch = { holder, machine, paths };
    void requestDirectory(context, 'watch', watch, () => alive);
    return () => {
      alive = false;
      off();
      void context.ui.request('watch', { holder, machine, paths: [] }).catch(() => undefined);
    };
  }, [context, directories, machine, repository, read, readMarks, refresh, revision]);
  return { columns, directories, refresh, loading, marks: status?.marks };
}
