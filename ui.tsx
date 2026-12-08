import { EditorView } from '@codemirror/view';
import { Vim, getCM } from '@replit/codemirror-vim';
import { createRoot } from 'react-dom/client';
import { type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DirectoryEntry, WorkspaceActive } from '@lengmoxxl/sdk';
import type { TabRecord, UiContext } from '@lengmoxxl/sdk/channel';
import { bindKeys } from '@lengmoxxl/sdk/keys';
import { FileColumn, columnState, type ColumnBuffers, type ColumnCommand } from './column';
import { DirectoryEditReview, bufferChanged, directoryLines, hasDirectoryChanges, originPath, planChanges, recordApplied, type DirectoryLocation, type DirectoryReviewState, type PlannedChange } from './edit';
import { changesDirectoryLocation, childOf, containsPath, directoryAfter, displayPath, entryText, machineKey, parentOf, relativeEntryPath, type DirectoryEditBinding, type DirectoryEditDirectory, type DirectoryEditPreview, type DirectoryEditRequest, type DirectoryEditResult, type DirectoryListing, type FileClick, type Font, type GitLetter, type GitStatus, type Settings, type TransferDirection } from './shared';
import { TransferFooter } from './transfer-footer';
import './style.css';

// What the tab is called, and the id the window remembers it by when it opens it again.
const identity = { id: 'directory', title: '文件' };
export const title = identity.title;
let activeWorkspaceId: string | undefined;
let font: Font;

// A directory, which is the only kind of entry a tab here shows: a file is handed to the editor instead.
type Directory = Omit<FileClick, 'type'> & { type: 'directory' };
type Review = { request: DirectoryEditRequest; base: string; plan: PlannedChange[]; state: DirectoryReviewState };

// One tab: the directory its columns start from, the file a reveal asked to hold, and the call that draws it, which
// `openTab` fills in once the mount has a root and hands back to the window as the tab's `onSelect`. A window keeps one
// tab per workspace, so this is what a workspace's browsing has of its own.
type Tab = {
  key: string;
  shown?: Directory;
  // The directory the tab showed before the one it shows now, which the picker reads to take the keys along when the
  // chain changes under them.
  previous?: Directory;
  workspace?: DirectoryLocation;
  resolving?: Promise<FileClick>;
  held?: FileClick;
  buffers: ColumnBuffers;
  review?: Review;
  refresh?: (replaced: Set<string>) => void;
  paint: () => void;
};
const tabs = new Map<string, Tab>();
const currentIdentity = (directory: DirectoryLocation, captured: string) => directory.identitiesAfterMove?.get(captured) ?? captured;
function editedDirectoryBindings(tab: Tab, machine: string) {
  const directories: DirectoryEditBinding[] = [];
  for (const [location, buffer] of tab.buffers) {
    if (location.machine !== machine || location.removed) continue;
    const state = columnState(buffer);
    const { identity } = state.field(directoryLines).baseline;
    if (identity !== undefined && bufferChanged(state)) directories.push({ path: location.path, identity: currentIdentity(location, identity) });
  }
  return directories;
}

// A directory's buffers and Vim registers keep the same reference when its path changes.
const locations = new Map<string, Map<string, DirectoryLocation[]>>();
let lastLocationId = 0;
function locationAt(machine: string, path: string, buffers: ColumnBuffers) {
  let known = locations.get(machine);
  if (!known) locations.set(machine, known = new Map());
  const group = known.get(path);
  if (group?.length === 1) return group[0];
  if (group) {
    const edited = group.find((location) => {
      const buffer = buffers.get(location);
      return buffer !== undefined && bufferChanged(columnState(buffer));
    });
    return edited ?? group.find((location) => buffers.get(location) instanceof EditorView) ??
      group.find((location) => buffers.has(location)) ?? group[0];
  }
  const location = { machine, path, id: ++lastLocationId };
  known.set(path, [location]);
  return location;
}
// A directory can be sent before its tab was opened, since the sender asks for the tab after sending it: it waits
// here, per workspace, for the tab that will show it, with the file a reveal wants held.
const waiting = new Map<string, { shown: Directory; held?: FileClick }>();

const watch = (context: UiContext, machine: FileClick['machine'], holder: string, paths: string[], act: (path: string) => void) => {
  // The plugin can be disposed before either request lands, and the machine can be gone; neither is worth a pageerror.
  void context.ui.request('watch', { holder, machine, paths }).catch(() => undefined);
  const off = context.ui.subscribe<string>('changed', (path) => { if (paths.includes(path)) act(path); });
  return () => { off(); void context.ui.request('watch', { holder, machine, paths: [] }).catch(() => undefined); };
};

// The last name of a path, which is what sits under the path above it.
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const searchNeedle = (query: string) => query.trim().toLowerCase();
const editProblem = ({ base, request: { path } }: Review, problem: string) =>
  path === base ? problem : `${entryText({ name: displayPath(base, path), isDirectory: path !== '/' })} · ${problem}`;

// The directory chain from what the path and the base path have in common down to the path itself: the picker gives
// every level a column of its own.
function chain(path: string, base: string) {
  const directories: string[] = [];
  let current = path;
  for (; ; ) {
    directories.push(current);
    if (current === '/' || containsPath(current, base)) return directories.reverse();
    current = parentOf(current);
  }
}

// Which child a folder takes its state from when several of them changed: the conflict first, the untracked last.
const gitRanks: Record<GitLetter, number> = { '!': 0, D: 1, M: 2, T: 3, A: 4, R: 5, C: 6, U: 7 };

// A changed path's own letter, plus the most severe letter among its changed descendants for each folder above it.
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

function Picker({ context, directory, workspace, tab, navigate, startTransfer }: {
  context: UiContext;
  directory: Directory;
  workspace: string;
  tab: Tab;
  navigate: (file: FileClick, identity?: string) => void;
  startTransfer: (direction: TransferDirection, machine: FileClick['machine'], path: string) => void;
}) {
  const { key: holder, held, buffers, review } = tab;
  const machine = machineKey(directory.machine);
  const readOnly = tab.resolving !== undefined || [...tabs.values()].some((other) => {
    const review = other.review;
    return other !== tab && review?.state.phase === 'applying' && review.state.steps.some(changesDirectoryLocation) && machineKey(review.request.machine) === machine;
  });
  const [cached, setCached] = useState({ machine, listings: new Map<string, DirectoryListing>() });
  const listings = cached.machine === machine ? cached.listings : new Map<string, DirectoryListing>();
  const editedBindings = editedDirectoryBindings(tab, machine);
  const [dropped, setDropped] = useState(0);
  // Columns to read again: one is read again when the machine reports a change in it, and the listing already on
  // screen stays until the new one is in, so a directory that changes often does not blink.
  const [stale, setStale] = useState(new Set<string>());
  // Columns whose last read failed: the cached listing stays and a cue says the read failed. A failed column is read
  // again only when a retry or a change on disk marks it stale, so a failing read does not loop.
  const [failed, setFailed] = useState({ machine, columns: new Set<string>() });
  const failures = failed.machine === machine ? failed.columns : new Set<string>();
  const markFailed = (column: string, on: boolean) => setFailed((current) => {
    const columns = current.machine === machine ? current.columns : new Set<string>();
    if (columns.has(column) === on) return current;
    const next = new Set(columns);
    if (on) next.add(column);
    else next.delete(column);
    return { machine, columns: next };
  });
  const spendMark = (column: string) => setStale((current) => {
    if (!current.has(column)) return current;
    const next = new Set(current);
    next.delete(column);
    return next;
  });
  // Marks move with anything on disk, a column or the repository, so their read counts the changes this watch reports.
  const [changes, setChanges] = useState(0);
  const [git, setGit] = useState<{ workspace: string; root: string; marks: Map<string, GitLetter> }>();
  const [target, setTarget] = useState<{ column: string; name?: string; line?: number }>();
  // The columns the mouse widened, by the width the drag leaves them.
  const [widths, setWidths] = useState(new Map<string, number>());
  // The query the search box holds; `undefined` is the box closed.
  const [search, setSearch] = useState<{ column: string; query: string }>();
  // The open context menu, placed against the panel, and the file it was opened on.
  const [menu, setMenu] = useState<{ column: string; name: string; x: number; y: number }>();
  const [raised, setRaised] = useState<DirectoryLocation>();
  const [vimPanels, setVimPanels] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ column: string; left: number; width: number }>(undefined);
  const pane = useRef<HTMLDivElement>(null);
  const onBufferChange = () => tab.paint();
  useLayoutEffect(() => {
    tab.refresh = (replaced) => {
      const roots = [...replaced];
      // A separate cached path can reach the changed directory through a symlink.
      const cachedPaths = cached.machine === machine ? cached.listings.keys() : [];
      setStale((current) => new Set([...current, ...cachedPaths]));
      if (roots.length) {
        setCached((current) => {
          if (current.machine !== machine) return current;
          const listings = new Map([...current.listings].filter(([path]) => !roots.some((root) => containsPath(root, path))));
          return listings.size === current.listings.size ? current : { machine, listings };
        });
      }
      setChanges((count) => count + 1);
    };
    return () => { tab.refresh = undefined; };
  }, [tab, machine, cached]);
  const restoreFocus = useRef(false);
  const base = raised && !raised.removed ? raised.path : workspace;
  const directories = chain(directory.path, base);
  // `listings`, `directories` and `failures` are left out of the dependencies on purpose: they only say which columns this pass reads,
  // and what comes back is stored in them, so depending on them would read a column again for every column read.
  useEffect(() => {
    let alive = true;
    const reading = directories.filter((column) => stale.has(column) || (!listings.has(column) && !failures.has(column)));
    for (const column of reading) {
      void context.ui.request<DirectoryListing>('list', { machine: directory.machine, path: column })
        .then((listing) => {
          if (!alive) return;
          setCached((current) => ({ machine, listings: new Map(current.machine === machine ? current.listings : undefined).set(column, listing) }));
          markFailed(column, false);
          // A mark is spent by the read it asked for, so a pass that runs for another reason reads nothing again.
          spendMark(column);
        })
        .catch((problem: Error) => {
          if (!alive) return;
          context.notify.error(problem.message);
          markFailed(column, true);
          spendMark(column);
        });
    }
    return () => { alive = false; };
  }, [context, directory, machine, base, stale]);
  // The marks belong to the repository rather than to the columns, so they are read in a request of their own.
  useEffect(() => {
    if (!workspace) return;
    let alive = true;
    void context.ui.request<GitStatus | null>('git-status', { machine: directory.machine, path: workspace })
      .then((status) => { if (alive) setGit({ workspace, root: status?.root ?? '', marks: status ? markFolders(status) : new Map() }); })
      .catch(() => { if (alive) setGit({ workspace, root: '', marks: new Map() }); });
    return () => { alive = false; };
  }, [context, directory, workspace, changes]);
  // The watch follows the whole chain, columns and the repository once its root is known, so a change on disk reaches
  // the column it belongs to and the marks.
  const repository = git?.root ? childOf(git.root, '.git') : '';
  useEffect(() => watch(context, directory.machine, holder, repository ? [...directories, repository] : directories, (path) => {
    setChanges((count) => count + 1);
    // The repository is here for the marks alone, and `stale` holds the columns.
    if (path !== repository) setStale((current) => new Set(current).add(path));
  }), [context, directory, base, holder, repository]);
  // The columns a chain dropped are offered their room again when the chain changes, since another chain packs
  // differently.
  useEffect(() => setDropped(0), [directory, base]);
  // The deepest column stays on screen whatever the pane had to drop.
  const deepestIndex = directories.length - 1;
  const widened = widths.size > 0;
  const first = Math.min(dropped, deepestIndex);
  const shown = directories.slice(first);
  const deepest = directories[deepestIndex];
  const active = target && shown.includes(target.column) ? target.column : deepest;
  const activeLocation = locationAt(machine, active, buffers);
  const directoryBuffers = () => [...buffers].filter(([location]) => location.machine === machine).map(([, buffer]) => columnState(buffer));
  const activeBuffer = buffers.get(activeLocation);
  const mode = activeBuffer instanceof EditorView ? getCM(activeBuffer)?.state.vim : undefined;
  const canPreview = !review && !tab.resolving && !mode?.insertMode && !mode?.visualMode &&
    hasDirectoryChanges(directoryBuffers(), base);
  const matchesOf = (column: string, query: string) => {
    const needle = searchNeedle(query);
    const buffer = buffers.get(locationAt(machine, column, buffers));
    const state = buffer && columnState(buffer);
    const doc = state && bufferChanged(state) ? state.doc : undefined;
    const lines: number[] = [];
    let number = 0;
    for (const text of doc?.iterLines() ?? listings.get(column)?.entries.map(entryText) ?? []) {
      number++;
      if (text && text.toLowerCase().includes(needle)) lines.push(number);
    }
    return lines;
  };
  const matches = search === undefined ? [] : matchesOf(search.column, search.query);
  const matchAt = Math.max(0, target?.column === search?.column && target?.line !== undefined ? matches.indexOf(target.line) : -1);
  const searchIsVisible = search === undefined || shown.includes(search.column);
  useEffect(() => {
    if (!searchIsVisible) { restoreFocus.current = true; setSearch(undefined); }
  }, [searchIsVisible]);
  // A refreshed listing can shift a hit while the column keeps the cursor on that filename.
  useLayoutEffect(() => {
    if (!search || !searchIsVisible || !matches.length || target?.column !== search.column) return;
    const buffer = buffers.get(locationAt(machine, search.column, buffers));
    if (!(buffer instanceof EditorView)) return;
    const { state } = buffer;
    const cursor = state.doc.lineAt(state.selection.main.head).number;
    const line = matches.includes(cursor) ? cursor : matches[0];
    if (target.line !== line) setTarget({ column: search.column, line });
  });
  const activate = (column: string) => {
    setTarget((current) => current?.column === column ? current : { column });
  };
  useLayoutEffect(() => {
    const panel = pane.current?.closest<HTMLElement>('.sidebar-panel');
    if (!panel || review) return;
    const focus = (event?: Event) => {
      if (search !== undefined) {
        // A bare panel focus lets the shell's Ctrl+Shift+Q leave the search field.
        if (event?.type !== 'focus') panel.querySelector<HTMLInputElement>('.file-search input')?.focus();
        return;
      }
      const view = buffers.get(activeLocation);
      if (!(view instanceof EditorView) || document.activeElement === view.contentDOM) return;
      view.focus();
      view.dom.closest('.file-column')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    panel.addEventListener('focus', focus);
    panel.addEventListener('wangcai:shown', focus);
    // A column that leaves the chain takes the keys with it, so a directory the tab has left hands them to the new one.
    if (tab.previous !== undefined && tab.previous !== directory) {
      tab.previous = undefined;
      restoreFocus.current = true;
    }
    if (restoreFocus.current || document.activeElement === panel) {
      restoreFocus.current = false;
      focus();
    }
    return () => {
      panel.removeEventListener('focus', focus);
      panel.removeEventListener('wangcai:shown', focus);
    };
  }, [activeLocation, base, directory, dropped, menu, review, search, buffers, vimPanels]);
  // A reveal is spent when its file arrives so a later read leaves the Vim cursor where the keys put it. It seats with
  // the paint rather than after it, and after the focus effect has moved the keys, so that the column it names is the
  // one they end up in.
  const taken = useRef<FileClick>(undefined);
  useLayoutEffect(() => {
    if (!held || taken.current === held) return;
    const name = nameOf(held.path);
    if (!listings.get(deepest)?.entries.some((item) => item.name === name)) return;
    taken.current = held;
    if (active !== deepest && pane.current?.contains(document.activeElement)) restoreFocus.current = true;
    setTarget({ column: deepest, name });
  }, [held, listings, active, deepest]);
  // Fit the widths after the columns have laid out, transferring focus if a column has to be dropped.
  useLayoutEffect(() => {
    const element = pane.current;
    if (widened || !element || !element.clientWidth || element.scrollWidth <= element.clientWidth || dropped >= deepestIndex) return;
    restoreFocus.current ||= element.contains(document.activeElement);
    setDropped(dropped + 1);
  }, [directory, listings, dropped, deepestIndex, review, widened, vimPanels]);
  // What the page is asked to show, always on this tab's machine.
  const showPath = (type: FileClick['type'], path: string) => {
    tab.previous = type === 'directory' ? directory : undefined;
    navigate({ type, machine: directory.machine, path }, stale.has(path) ? undefined : listings.get(path)?.identity);
  };
  const pick = (column: string, item: DirectoryEntry) => {
    const path = childOf(column, item.name);
    if (item.isDirectory) setTarget({ column: path });
    showPath(item.isDirectory ? 'directory' : 'file', path);
  };
  const transfer = (direction: TransferDirection, path: string) => {
    restoreFocus.current ||= menu !== undefined;
    setMenu(undefined);
    startTransfer(direction, directory.machine, path);
  };
  // The menu is placed against the panel, so the pointer's place in it is where it opens, kept inside its edges.
  const openMenu = (event: MouseEvent, column: string, item: DirectoryEntry) => {
    const box = pane.current!.parentElement!.getBoundingClientRect();
    setMenu({ column, name: item.name, x: Math.min(event.clientX - box.left, box.width - 144), y: Math.min(event.clientY - box.top, box.height - 36) });
  };
  // Going above the base raises it to the parent.
  const out = () => {
    const path = directory.path;
    const parent = parentOf(path);
    if (parent === path) return;
    if (path === base) setRaised(locationAt(machine, parent, buffers));
    setTarget({ column: parent, name: nameOf(path) });
    showPath('directory', parent);
  };
  // The button puts the base path back on the workspace. The columns above it go, and a path the workspace does not
  // top comes back to it, since the chain has to start from the base.
  const resetBase = () => {
    setRaised(undefined);
    if (!containsPath(workspace, directory.path)) showPath('directory', workspace);
    else restoreFocus.current = true;
  };
  const reviewChanges = (path: string) => {
    const view = buffers.get(locationAt(machine, path, buffers));
    if (view instanceof EditorView) {
      const cm = getCM(view);
      const input = cm?.state.vim?.inputState;
      if (cm && input && (input.operator || input.keyBuffer.length || input.prefixRepeat.length)) Vim.handleKey(cm, '<Esc>', 'user');
      view.focus();
    }
    setSearch(undefined);
    setMenu(undefined);
    try {
      const plan = planChanges(directoryBuffers(), base);
      if (!plan.length) {
        context.notify.info('没有目录变更');
        return;
      }
      let root = plan[0].directory.path;
      for (const { change: { from, name } } of plan) {
        while (root !== '/' && (!name.startsWith(`${root}/`) || (from !== undefined && !from.startsWith(`${root}/`)))) root = parentOf(root);
      }
      const bindings: DirectoryEditBinding[] = [];
      for (const { directory, directoryIdentity, source } of plan) {
        if (directoryIdentity !== undefined) bindings.push({ path: directory.path, identity: currentIdentity(directory, directoryIdentity) });
        if (source?.directoryIdentity !== undefined) bindings.push({
          path: source.directory.path, identity: currentIdentity(source.directory, source.directoryIdentity),
        });
      }
      const request = { machine: directory.machine, path: root, bindings, changes: plan.map(({ directory, change }) => ({
        ...change, directory: displayPath(root, directory.path),
        from: change.from === undefined ? undefined : relativeEntryPath(root, change.from), name: relativeEntryPath(root, change.name),
      })) };
      const next: Review = { base: workspace && containsPath(workspace, root) ? workspace : base || root, request, plan, state: { phase: 'waiting' } };
      tab.review = next;
      tab.paint();
      const prepared = (result: DirectoryEditPreview) => {
        if (tab.review !== next) return;
        if ('steps' in result) next.state = { phase: 'ready', ...result };
        else {
          context.notify.error(editProblem(next, result.problem));
          next.state = { phase: 'failed' };
        }
        tab.paint();
      };
      void context.ui.request<DirectoryEditPreview>('preview-directory', request)
        .then(prepared, (error: Error) => prepared({ problem: error.message }));
    } catch (error) {
      context.notify.error((error as Error).message);
    }
  };
  const closeReview = () => {
    restoreFocus.current = true;
    tab.review = undefined;
    tab.paint();
  };
  const applyChanges = async () => {
    const review = tab.review;
    if (review?.state.phase !== 'ready') return;
    const { request, plan: changes } = review;
    const { steps, directoryStamp } = review.state;
    if (changes.some(({ directory, name, source, change }) =>
      directory.removed || childOf(directory.path, name) !== change.name ||
      (source !== undefined && (source.directory.removed || originPath(source) !== change.from)))) {
      context.notify.error(editProblem(review, '目录已变化，请重新预览'));
      review.state = { phase: 'failed', steps };
      tab.paint();
      return;
    }
    const { path, machine } = request;
    const owner = machineKey(machine);
    const movesFolders = steps.some(changesDirectoryLocation);
    const repaintOtherTabs = () => {
      if (!movesFolders) return;
      for (const other of tabs.values()) {
        if (other !== tab && other.shown && machineKey(other.shown.machine) === owner) other.paint();
      }
    };
    review.state = { phase: 'applying', steps, directoryStamp };
    tab.paint();
    repaintOtherTabs();
    try {
      const editedElsewhere = new Set<string>();
      if (movesFolders) {
        for (const other of tabs.values()) {
          if (other === tab) continue;
          for (const [directory, buffer] of other.buffers) {
            if (directory.machine === owner && !directory.removed && hasDirectoryChanges([columnState(buffer)], base)) editedElsewhere.add(directory.path);
          }
        }
      }
      const known = new Set([...locations.get(owner)?.keys() ?? [], ...editedElsewhere]);
      const directories = [...known].map<DirectoryEditDirectory>((path) => ({ path, editedElsewhere: editedElsewhere.has(path) ? true : undefined }));
      const result = await context.ui.request<DirectoryEditResult>('edit-directory', { ...request, reviewed: { steps, directoryStamp }, directories });
      const replaced = new Set<string>();
      for (const name of result.created ?? []) {
        const directory = childOf(path, name);
        replaced.add(directory);
      }
      const created = result.created?.map((name) => entryText({ name, isDirectory: true }));
      const problem = result.problem && `${created?.length ? `已新建 ${created.join('、')}。` : ''}${result.problem}`;
      const refresh = () => {
        for (const current of tabs.values()) {
          if (current.shown && machineKey(current.shown.machine) === owner) current.refresh?.(replaced);
        }
      };
      if (problem && !result.applied.length) {
        if (result.created?.length || result.changedOnDisk) refresh();
        context.notify.error(editProblem(review, problem));
        review.state = { phase: 'failed', steps };
        return;
      }
      const applied = result.applied.map((index) => changes[index]);
      const editedDirectories = new Set<DirectoryLocation>();
      for (const { directory, source, change } of applied) {
        editedDirectories.add(directory);
        if (source && !change.copy) editedDirectories.add(source.directory);
        if (change.isDirectory) {
          replaced.add(change.name);
          if (change.from !== undefined && !change.copy) replaced.add(change.from);
        }
      }
      for (const location of editedDirectories) {
        const buffer = buffers.get(location);
        if (!buffer) continue;
        const updates = recordApplied(columnState(buffer), applied, !result.problem);
        if (buffer instanceof EditorView) buffer.update(updates);
        else {
          const next = updates[updates.length - 1].state;
          if (bufferChanged(next)) buffers.set(location, next);
          else buffers.delete(location);
        }
      }
      const folders = result.applied.map((index) => ({
        ...changes[index].change, paths: result.directoryPaths?.[index],
      })).filter(changesDirectoryLocation);
      if (folders.length) {
        const aliases = Object.entries(result.aliases ?? {});
        const detached = new Set(result.detached);
        for (const { paths } of folders) {
          if (!paths) continue;
          replaced.add(paths.source);
          if (paths.destination !== undefined) replaced.add(paths.destination);
        }
        for (const [alias, original] of aliases) if (replaced.has(original)) replaced.add(alias);
        const known = locations.get(owner);
        if (known) {
          const moved = new Map<string, { locations: DirectoryLocation[]; followedLink: boolean }>();
          for (const [path, group] of known) {
            const { path: next, relocated, removed, followedLink } = directoryAfter(path, folders, aliases, detached, result.linkFallbacks);
            if (!relocated && !removed) continue;
            known.delete(path);
            if (removed) {
              for (const location of group) location.removed = true;
              continue;
            }
            const identity = result.movedIdentities?.[path];
            if (identity) {
              for (const location of group) {
                const identities = location.identitiesAfterMove ??= new Map();
                for (const [original, current] of identities) {
                  if (current === identity.previous) identities.set(original, identity.current);
                }
                identities.set(identity.previous, identity.current);
              }
            }
            const others = moved.get(next);
            if (others) {
              others.locations.push(...group);
              others.followedLink ||= followedLink;
            } else moved.set(next, { locations: group, followedLink });
          }
          for (const [path, { locations: group, followedLink }] of moved) {
            for (const location of group) location.path = path;
            const existing = followedLink ? known.get(path) : undefined;
            if (existing) existing.push(...group);
            else known.set(path, group);
          }
        }
        for (const current of tabs.values()) {
          const shown = current.shown;
          if (!shown || machineKey(shown.machine) !== owner) continue;
          const { path } = directoryAfter(shown.path, folders, aliases, detached, result.linkFallbacks);
          if (path !== shown.path) show(context, current, { ...shown, path });
        }
      }
      refresh();
      if (problem) context.notify.error(`已应用 ${result.applied.length} 项。${editProblem(review, problem)}`);
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      context.notify.error(editProblem(review, problem));
      review.state = { phase: 'failed', steps };
    } finally {
      if (review.state.phase === 'failed') tab.paint();
      else closeReview();
      repaintOtherTabs();
    }
  };
  const command = (key: ColumnCommand, column: string, entry?: DirectoryEntry) => {
    if (tab.resolving) return;
    if (key === 'parent') out();
    else if (key === 'review') reviewChanges(column);
    else if (key === 'search') {
      const buffer = buffers.get(locationAt(machine, column, buffers));
      const state = buffer && columnState(buffer);
      setTarget({ column, line: state?.doc.lineAt(state.selection.main.head).number });
      setSearch({ column, query: '' });
    }
    else if (key === 'open' && entry) pick(column, entry);
    else if (key === 'download' && entry && !entry.isDirectory) transfer('download', childOf(column, entry.name));
    else if (key === 'upload') transfer('upload', column);
  };
  // A query picks its first match as it is typed, so the box and the columns agree on what is held.
  const type = (query: string) => {
    if (!search) return;
    const [line] = matchesOf(search.column, query);
    setSearch({ ...search, query });
    if (line !== undefined) setTarget({ column: search.column, line });
  };
  const searchStep = (delta: number) => {
    const line = matches[Math.min(matches.length - 1, Math.max(0, matchAt + delta))];
    if (search && line !== undefined) setTarget({ column: search.column, line });
  };
  useEffect(() => {
    const panel = pane.current?.closest<HTMLElement>('.sidebar-panel');
    if (!panel) return;
    if (search === undefined) {
      if (menu) return bindKeys(panel, [{ keys: '<Escape>', run: () => setMenu(undefined) }]);
      return;
    }
    const closeSearch = () => {
      restoreFocus.current = true;
      setSearch(undefined);
    };
    return bindKeys(panel, [
      { keys: '<Escape>', insert: true, run: closeSearch },
      { keys: '<Enter>', insert: true, run: closeSearch },
      { keys: '<Down>', insert: true, run: () => searchStep(1) },
      { keys: '<Up>', insert: true, run: () => searchStep(-1) },
    ]);
  });
  const grab = (column: string) => (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const box = event.currentTarget.parentElement!.getBoundingClientRect();
    drag.current = { column, left: event.clientX, width: box.width };
  };
  const widen = (event: ReactPointerEvent<HTMLDivElement>) => {
    const held = drag.current;
    if (!held) return;
    // The narrowest a column may get is CSS's, which clamps what the drag stores.
    setWidths((current) => new Map(current).set(held.column, Math.round(held.width + event.clientX - held.left)));
  };
  const release = () => {
    drag.current = undefined;
  };
  return <div className="file-columns" tabIndex={review ? -1 : undefined} onKeyDownCapture={(event) => {
    if (tab.resolving && !tab.review && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
    }
  }} onKeyDown={(event) => {
    const phase = tab.review?.state.phase;
    if (!phase || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (phase === 'applying' || event.repeat) return;
    const action = event.key === 'Escape' || event.key === 'n' ? closeReview
      : phase === 'ready' && (event.key === 'y' || (event.key === 'Enter' && !(event.target as Element).closest('button'))) ? applyChanges : undefined;
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    void action();
  }}>
    <div className="file-header">
      <button className="file-button" aria-label="回到工作区" title={`回到工作区 ${workspace}`} disabled={!!review || base === workspace} onClick={resetBase}>
        <svg className="file-glyph" aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M3 9.5 10 3l7 6.5V17H3z" /><path d="M8 17v-4h4v4" /></svg>
      </button>
      <div className="file-base" title={review?.base ?? base}>{review?.base ?? base}</div>
      {search !== undefined && <div className="file-search">
        <input aria-label="搜索" placeholder="搜索本栏" spellCheck={false} autoFocus value={search.query} onChange={(event) => type(event.target.value)} />
        {searchNeedle(search.query) !== '' && <span className="file-search-count">{matches.length ? `${matchAt + 1}/${matches.length}` : '无匹配'}</span>}
      </div>}
    </div>
    <div className="file-column-row" ref={pane} hidden={review !== undefined} data-resized={widened ? '' : undefined} onPointerDown={() => {
      const view = buffers.get(activeLocation);
      const cm = view instanceof EditorView ? getCM(view) : null;
      if (cm?.state.vim?.inputState.keyBuffer.length) Vim.handleKey(cm, '<Esc>', 'user');
      restoreFocus.current ||= search !== undefined;
      setSearch(undefined);
      setMenu(undefined);
    }}>
      {vimPanels && shown.map((column, index) => {
        const width = widths.get(column);
        const location = locationAt(machine, column, buffers);
        const listing = listings.get(column);
        const editingElsewhere = editedBindings.some(({ path, identity }) => path !== column && identity === listing?.identity);
        return <div key={`${location.id}:${column}`} className="file-column" style={width === undefined ? undefined : { width, maxWidth: 'none' }}>
          <FileColumn location={location} bottomContainer={vimPanels} buffers={buffers} listing={listing} opened={shown[index + 1]} readOnly={readOnly || editingElsewhere}
            failed={failures.has(column)} onRetry={() => setStale((current) => new Set(current).add(column))}
            marks={git?.workspace === workspace ? git.marks : undefined} active={column === active}
            search={search?.column === column ? { needle: searchNeedle(search.query), current: target?.column === column ? target.line : undefined } : undefined}
            target={target?.column === column ? target : undefined} onFocus={activate} onBufferChange={onBufferChange} onCommand={command} onMenu={openMenu} />
          <div className="file-resize" role="separator" aria-orientation="vertical" aria-label={`调整 ${column} 的宽度`} onPointerDown={grab(column)} onPointerMove={widen} onPointerUp={release} onPointerCancel={release} />
        </div>;
      })}
    </div>
    <div className="file-vim-panels" ref={setVimPanels} hidden={review !== undefined} />
    {menu && <div className="file-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
      <button role="menuitem" onClick={() => transfer('download', childOf(menu.column, menu.name))}>下载到 Downloads</button>
    </div>}
    {review ? <DirectoryEditReview path={review.request.path} base={review.base} planned={review.request.changes} state={review.state}
      onBack={closeReview} onApply={() => void applyChanges()} /> : <>
      {canPreview && <div className="file-edit-footer" data-editing>
        <button type="button" className="file-edit-button file-edit-primary" onClick={() => reviewChanges(active)}>
          预览<kbd aria-hidden="true">=</kbd>
        </button>
      </div>}
    </>}
  </div>;
}

// The page a tab draws: the path bar and the columns under it, or the one line about why there is no
// directory to draw — a failure, still connecting, or no terminal to take one from.
function Page({ context, workspaceId, tab }: { context: UiContext; workspaceId?: string; tab: Tab }) {
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const startTransfer = (direction: TransferDirection, machine: FileClick['machine'], path: string) => {
    // A refusal is told to the user where it happens, in the plugin's main.
    void context.ui.request(direction, { machine, path });
  };
  // Following the workspace in front: a tab with no directory of its own starts at the workspace's, and every tab
  // learns that directory either way, since it is where its columns start.
  useEffect(() => {
    let alive = true;
    let request = 0;
    const off = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => {
      if (workspaceId !== undefined && value !== null && value.workspaceId !== workspaceId) return;
      const id = ++request;
      setLoading(value !== null);
      setFailed(false);
      if (!value) return;
      void context.ui.request<FileClick>('resolve', value)
        .then((resolved) => {
          if (!alive || id !== request) return;
          tab.workspace = locationAt(machineKey(resolved.machine), resolved.path, tab.buffers);
          setLoading(false);
          if (!tab.shown) show(context, tab, resolved);
          else tab.paint();
        })
        .catch((problem: Error) => { if (alive && id === request) { setLoading(false); setFailed(true); context.notify.error(problem.message); } });
    });
    void context.global.publish('workspace:query', null);
    return () => { alive = false; off(); };
  }, [context, workspaceId]);
  const directory = tab.shown;
  return <section className="file-browser" aria-label="文件选择">
    {directory
      ? <Picker context={context} directory={directory} workspace={tab.workspace?.path ?? ''} tab={tab}
          navigate={(file, identity) => show(context, tab, file, undefined, identity)}
          startTransfer={startTransfer} />
      : <div className="file-message">{loading ? '正在读取…'
          : failed ? <button type="button" className="file-message-retry" onClick={() => void context.global.publish('workspace:query', null)}>工作区解析失败，点击刷新重试</button>
          : '请选择一个已连接的终端'}</div>}
    <TransferFooter context={context} />
  </section>;
}

// The click as the directory it is: a file never stays in this panel, so what a tab or a waiting workspace keeps of one
// is always a directory.
const asDirectory = (file: FileClick): Directory => ({ ...file, type: 'directory' });

// What a tab shows: a directory is its own, and a file goes to the editor, which is where it is read. A reveal's file
// rides along as `held` for the picker to seat; any other move clears it.
function show(context: UiContext, tab: Tab, file: FileClick, held?: FileClick, knownIdentity?: string) {
  if (file.type === 'file') {
    if (tab.resolving) {
      tab.resolving = undefined;
      tab.paint();
    }
    void context.global.publish('onclick', file);
    return;
  }
  const directory = asDirectory(file);
  const display = (path: string) => {
    tab.resolving = undefined;
    tab.shown = { ...directory, path };
    tab.held = held;
    tab.paint();
  };
  const machine = machineKey(file.machine);
  if (tab.shown && machineKey(tab.shown.machine) === machine && containsPath(file.path, tab.shown.path)) {
    display(file.path);
    return;
  }
  const knownDirectories = editedDirectoryBindings(tab, machine).filter(({ path }) => !containsPath(path, file.path));
  if (!knownDirectories.length || (knownIdentity !== undefined && !knownDirectories.some(({ identity }) => identity === knownIdentity))) {
    display(file.path);
    return;
  }
  const resolving = context.ui.request<FileClick>('resolve', { machine: file.machine, path: file.path, base: '/', knownDirectories });
  tab.resolving = resolving;
  tab.paint();
  const resolved = (path: string) => { if (tab.resolving === resolving) display(path); };
  void resolving.then(({ path }) => resolved(path), () => resolved(file.path));
}

export function open(context: UiContext, record?: TabRecord) {
  if (!record || record.id === identity.id) openTab(context, record?.workspaceId ?? activeWorkspaceId);
}

function openTab(context: UiContext, workspaceId?: string) {
  const key = workspaceId ?? '';
  const tab: Tab = tabs.get(key) ?? { key, paint: () => {}, buffers: new Map() };
  Object.assign(tab, waiting.get(key));
  waiting.delete(key);
  tabs.set(key, tab);
  context.host.tabs({ ...identity, workspaceId, onClose() {
    if (tab.review?.state.phase === 'applying') return;
    tab.resolving = undefined;
    tab.review = undefined;
    if (tabs.get(tab.key) === tab && ![...tab.buffers].some(([directory, buffer]) => !directory.removed && bufferChanged(columnState(buffer)))) tabs.delete(tab.key);
  }, mount(container: HTMLElement) {
    container.style.fontFamily = font.family;
    const mounted = createRoot(container);
    tab.paint = () => mounted.render(<Page context={context} workspaceId={workspaceId} tab={tab} />);
    tab.paint();
    return { onSelect: tab.paint, dispose: () => { tab.paint = () => {}; mounted.unmount(); } };
  } });
}

export async function mount(_container: HTMLElement, context: UiContext) {
  font = (context.host.config as Settings).font;
  const offActive = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => {
    activeWorkspaceId = value?.workspaceId;
    // The shell moves unscoped tabs into the first selected workspace.
    const unassigned = tabs.get('');
    if (activeWorkspaceId !== undefined && unassigned) {
      tabs.delete('');
      unassigned.key = activeWorkspaceId;
      tabs.set(activeWorkspaceId, unassigned);
    }
  });
  void context.global.publish('workspace:query', null);
  // A link or a reveal asks the workspace in front to show a directory, and the view to come forward. The tab is told
  // it is leaving the directory it shows, since a column that leaves takes the keys with it.
  const showInFront = (shown: Directory, held?: FileClick) => {
    const key = activeWorkspaceId ?? '';
    const tab = tabs.get(key);
    if (tab) {
      tab.previous = tab.shown;
      show(context, tab, shown, held);
    } else waiting.set(key, { shown, held });
    // A view is asked for by the name the plugin has in `init.ts`, which is `files`; this tab's own id is `directory`.
    void context.global.publish('core:show-view', { plugin: 'files' });
  };
  // A directory link clicked elsewhere is shown here rather than in the editor.
  const off = context.global.subscribe<FileClick>('onclick', (file) => {
    if (file.type !== 'directory') return;
    showInFront(asDirectory(file));
  });
  // A reveal names a file rather than its directory: the directory is shown and the file is what the picker holds.
  const offReveal = context.global.subscribe<FileClick>('files:reveal', (file) => {
    showInFront(asDirectory({ ...file, path: parentOf(file.path) }), file);
  });
  return () => { offActive(); off(); offReveal(); };
}
