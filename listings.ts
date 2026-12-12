import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { childOf, containsPath, parentOf, type DirectoryListing, type FileClick, type GitLetter, type GitStatus } from './shared';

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

interface Column {
  listing?: DirectoryListing;
  failed?: boolean;
}

export function useListings(context: UiContext, directory: FileClick, base: string, workspace: string) {
  const { machine, path } = directory;
  const directories = useMemo(() => chain(path, base), [path, base]);
  const [columns, setColumns] = useState(() => new Map<string, Column>());
  const [revision, refreshMarks] = useReducer((n: number) => n + 1, 0);
  // An absent path needs a read. A settled one stays registered until retry or navigation.
  const reads = useRef(new Map<string, Promise<DirectoryListing> | null>());
  const read = useCallback((path: string) => {
    const pending = context.ui.request<DirectoryListing>('list', { machine, path });
    reads.current.set(path, pending);
    const finish = (listing?: DirectoryListing, error?: Error) => {
      if (reads.current.get(path) !== pending) return;
      reads.current.set(path, null);
      if (error) context.notify.error(error.message);
      setColumns(current => new Map(current).set(path, listing
        ? { listing }
        : { listing: current.get(path)?.listing, failed: true }));
    };
    void pending.then(finish, problem => finish(undefined, problem));
  }, [context, machine]);

  useLayoutEffect(() => () => reads.current.clear(), []);
  useLayoutEffect(() => {
    // Keep the last listing editable on return, but refresh it after any gap in the watch.
    for (const path of reads.current.keys()) if (!directories.includes(path)) reads.current.delete(path);
    for (const path of directories) if (!reads.current.has(path)) read(path);
  }, [directories, read, revision]);

  const [git, setGit] = useState<{ workspace: string; root: string; marks: Map<string, GitLetter> }>();
  useEffect(() => {
    if (!workspace) return;
    let alive = true;
    void context.ui.request<GitStatus | null>('git-status', { machine, path: workspace }).catch(() => null).then(status => {
      if (alive) setGit({ workspace, root: status?.root ?? '', marks: status ? markFolders(status) : new Map() });
    });
    return () => { alive = false; };
  }, [context, directory, workspace, revision]);
  const status = git?.workspace === workspace ? git : undefined;
  const repository = status?.root ? childOf(status.root, '.git') : '';
  useEffect(() => {
    const holder = crypto.randomUUID();
    const paths = repository ? [...new Set([...directories, repository])] : directories;
    const off = context.ui.subscribe<{ holder: string; path: string }>('changed', event => {
      if (event.holder !== holder) return;
      refreshMarks();
      if (directories.includes(event.path)) read(event.path);
    });
    void context.ui.request('watch', { holder, machine, paths }).catch(() => undefined);
    return () => {
      off();
      void context.ui.request('watch', { holder, machine, paths: [] }).catch(() => undefined);
    };
  }, [context, directories, machine, repository, read]);

  const refresh = useCallback((replaced: Set<string>) => {
    const roots = [...replaced];
    if (roots.length) setColumns(current => new Map([...current].filter(([path]) => !roots.some(root => containsPath(root, path)))));
    // A move can change the chain itself. Read the columns after the new paths have rendered.
    reads.current.clear();
    refreshMarks();
  }, []);
  return { columns, directories, refresh, read, marks: status?.marks };
}
