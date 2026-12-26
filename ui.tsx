import { EditorView } from '@codemirror/view';
import { Vim, getCM } from '@replit/codemirror-vim';
import { createRoot } from 'react-dom/client';
import { type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DirectoryEntry, WorkspaceActive } from '@lengmoxxl/sdk';
import type { TabRecord, UiContext } from '@lengmoxxl/sdk/channel';
import { bindKeys, pressIn } from '@lengmoxxl/sdk/keys';
import { FileColumn, columnState, type ColumnBuffers, type ColumnCommand } from './column';
import { DirectoryEditReview, bufferChanged, directoryLines, hasDirectoryChanges, originPath, planChanges, recordApplied, type DirectoryLocation, type DirectoryReviewState, type PlannedChange } from './edit';
import { changesDirectoryLocation, childOf, containsPath, directoryAfter, displayPath, entryText, machineKey, parentOf, relativeEntryPath, type DirectoryEditBinding, type DirectoryEditDirectory, type DirectoryEditPreview, type DirectoryEditRequest, type DirectoryEditResult, type FileClick, type Font, type Settings, type TransferDirection } from './shared';
import { requestDirectory, useListings } from './listings';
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

// The last name of a path, which is what sits under the path above it.
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const searchNeedle = (query: string) => query.trim().toLowerCase();
const editProblem = ({ base, request: { path } }: Review, problem: string) =>
  path === base ? problem : `${entryText({ name: displayPath(base, path), isDirectory: path !== '/' })} · ${problem}`;

function RefreshButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return <button type="button" className="file-button" aria-label="刷新" title="刷新" disabled={disabled}
    onMouseDown={event => event.preventDefault()} onClick={event => {
      if (document.activeElement === event.currentTarget) {
        const panel = event.currentTarget.closest<HTMLElement>('.sidebar-panel');
        (panel?.querySelector<HTMLInputElement>('.file-search input') ?? panel)?.focus();
      }
      onClick();
    }}>
    <svg className="file-glyph" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13.3 6.7A5.3 5.3 0 1 0 12 12 M13.3 2.7v4h-4" />
    </svg>
  </button>;
}

function Picker({ context, directory, workspace, tab, startTransfer, retryWorkspace }: {
  context: UiContext;
  directory: Directory;
  workspace: string;
  tab: Tab;
  startTransfer: (direction: TransferDirection, machine: FileClick['machine'], path: string) => void;
  retryWorkspace?: () => void;
}) {
  const { held, buffers, review } = tab;
  const machine = machineKey(directory.machine);
  const readOnly = tab.resolving !== undefined || [...tabs.values()].some((other) => {
    const review = other.review;
    return other !== tab && review?.state.phase === 'applying' && review.state.steps.some(changesDirectoryLocation) && machineKey(review.request.machine) === machine;
  });
  const editedBindings = editedDirectoryBindings(tab, machine);
  const [dropped, setDropped] = useState(0);
  const [target, setTarget] = useState<{ column: string; name?: string; line?: number }>();
  // The columns the mouse widened, by the width the drag leaves them.
  const [widths, setWidths] = useState(new Map<string, number>());
  // The query the search box holds; `undefined` is the box closed.
  const [search, setSearch] = useState<{ column: string; query: string }>();
  // The open context menu, placed against the panel, and the file it was opened on.
  const [menu, setMenu] = useState<{ column: string; name: string; x: number; y: number }>();
  // The path picked as the old side of a comparison, waiting for the file it is compared against.
  const [compare, setCompare] = useState<string>();
  const [raised, setRaised] = useState<DirectoryLocation>();
  const [vimPanels, setVimPanels] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ column: string; left: number; width: number }>(undefined);
  const pane = useRef<HTMLDivElement>(null);
  const onBufferChange = () => tab.paint();
  const restoreFocus = useRef(false);
  const base = raised && !raised.removed ? raised.path : workspace;
  const { directories, columns, marks, loading, refresh } = useListings(context, directory, base, workspace);
  useLayoutEffect(() => {
    tab.refresh = refresh;
    return () => { tab.refresh = undefined; };
  }, [tab, refresh]);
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
    for (const text of doc?.iterLines() ?? columns.get(column)?.entries.map(entryText) ?? []) {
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
    if (!columns.get(deepest)?.entries.some((item) => item.name === name)) return;
    taken.current = held;
    if (active !== deepest && pane.current?.contains(document.activeElement)) restoreFocus.current = true;
    setTarget({ column: deepest, name });
  }, [held, columns, active, deepest]);
  // Fit the widths after the columns have laid out, transferring focus if a column has to be dropped.
  useLayoutEffect(() => {
    const element = pane.current;
    if (widened || !element || !element.clientWidth || element.scrollWidth <= element.clientWidth || dropped >= deepestIndex) return;
    restoreFocus.current ||= element.contains(document.activeElement);
    setDropped(dropped + 1);
  }, [directory, columns, dropped, deepestIndex, review, widened, vimPanels]);
  // What the page is asked to show, always on this tab's machine.
  const showPath = (type: FileClick['type'], path: string) => {
    tab.previous = type === 'directory' ? directory : undefined;
    show(context, tab, { type, machine: directory.machine, path });
  };
  const pick = (column: string, item: DirectoryEntry) => {
    const path = childOf(column, item.name);
    if (item.isDirectory) setTarget({ column: path });
    showPath(item.isDirectory ? 'directory' : 'file', path);
  };
  // The first press marks a file for comparison; the second opens the pair through the editor's git:// diff resource.
  const compareFile = (path: string) => {
    if (compare === path) {
      setCompare(undefined);
      return;
    }
    if (compare === undefined) {
      setCompare(path);
      return;
    }
    const old = compare;
    setCompare(undefined);
    showPath('file', `git://${path}@:worktree~:worktree?old=${old}`);
  };
  // An external rename or removal takes the selected file with it.
  useEffect(() => {
    if (compare === undefined) return;
    const parent = parentOf(compare);
    if (!directories.includes(parent)) return;
    const listing = columns.get(parent);
    if (listing && !listing.entries.some((entry) => entry.name === nameOf(compare))) setCompare(undefined);
  }, [compare, columns, directories]);
  const transfer = (direction: TransferDirection, path: string) => {
    restoreFocus.current ||= menu !== undefined;
    setMenu(undefined);
    startTransfer(direction, directory.machine, path);
  };
  // The menu is placed against the panel, so the pointer's place in it is where it opens, kept inside its edges.
  const openMenu = (event: MouseEvent, column: string, item: DirectoryEntry) => {
    const box = pane.current!.parentElement!.getBoundingClientRect();
    setMenu({ column, name: item.name, x: Math.min(event.clientX - box.left, box.width - 144), y: Math.max(0, Math.min(event.clientY - box.top, box.height - 60)) });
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
          next.state = { phase: 'failed', stage: 'preview' };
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
      review.state = { phase: 'failed', stage: 'apply', steps };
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
      const knownPaths = new Set([...locations.get(owner)?.keys() ?? [], ...editedElsewhere]);
      const directories = [...knownPaths].map<DirectoryEditDirectory>((path) => ({ path, editedElsewhere: editedElsewhere.has(path) ? true : undefined }));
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
        review.state = { phase: 'failed', stage: 'apply', steps };
        return;
      }
      const applied = result.applied.map((index) => changes[index]);
      if (compare !== undefined && applied.some(({ change }) => !change.copy && (
        change.isDirectory
          ? containsPath(change.from ?? change.name, compare) || containsPath(change.name, compare)
          : change.from === compare || change.name === compare))) setCompare(undefined);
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
      review.state = { phase: 'failed', stage: 'apply', steps };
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
    else if (key === 'compare' && entry && !entry.isDirectory) compareFile(childOf(column, entry.name));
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
    ], { ignore: event => event.key === 'Enter' && pressIn(event, '.file-header button') });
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
  const menuPath = menu && childOf(menu.column, menu.name);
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
      <RefreshButton disabled={!!review || readOnly || loading} onClick={() => {
        setMenu(undefined);
        retryWorkspace?.();
        refresh();
      }} />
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
        const listing = columns.get(column);
        const editingElsewhere = editedBindings.some(({ path, identity }) => path !== column && identity === listing?.identity);
        return <div key={`${location.id}:${column}`} className="file-column" style={width === undefined ? undefined : { width, maxWidth: 'none' }}>
          <FileColumn location={location} bottomContainer={vimPanels} buffers={buffers} listing={listing} opened={shown[index + 1]} readOnly={readOnly || editingElsewhere}
            marks={marks} active={column === active} compare={compare}
            search={search?.column === column ? { needle: searchNeedle(search.query), current: target?.column === column ? target.line : undefined } : undefined}
            target={target?.column === column ? target : undefined} onFocus={activate} onBufferChange={onBufferChange} onCommand={command} onMenu={openMenu} />
          <div className="file-resize" role="separator" aria-orientation="vertical" aria-label={`调整 ${column} 的宽度`} onPointerDown={grab(column)} onPointerMove={widen} onPointerUp={release} onPointerCancel={release} />
        </div>;
      })}
    </div>
    <div className="file-vim-panels" ref={setVimPanels} hidden={review !== undefined} />
    {menu && menuPath && <div className="file-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
      <button role="menuitem" onClick={() => transfer('download', menuPath)}>下载到 Downloads</button>
      <button role="menuitem" onClick={() => {
        restoreFocus.current ||= menu !== undefined;
        setMenu(undefined);
        compareFile(menuPath);
      }}>{compare === menuPath ? '取消比较选择' : compare !== undefined ? '与已选文件比较' : '选择以比较'}</button>
    </div>}
    {review ? <DirectoryEditReview path={review.request.path} base={review.base} planned={review.request.changes} state={review.state}
      onBack={closeReview} onApply={() => void applyChanges()} /> : <>
      {compare !== undefined && <div className="file-compare-footer" role="status">
        <span className="file-compare-label" title={compare}>比较基准：{displayPath(base, compare)}</span>
        <button type="button" className="file-edit-button" onMouseDown={(event) => event.preventDefault()} onClick={() => setCompare(undefined)}>取消比较</button>
      </div>}
      {canPreview && <div className="file-edit-footer" data-editing>
        <button type="button" className="file-edit-button file-edit-primary" onClick={() => reviewChanges(active)}>
          预览<kbd aria-hidden="true">=</kbd>
        </button>
      </div>}
    </>}
  </div>;
}

function Page({ context, workspaceId, tab }: { context: UiContext; workspaceId?: string; tab: Tab }) {
  const [resolution, setResolution] = useState<'idle' | 'loading' | 'failed'>('idle');
  const queryWorkspace = () => void context.global.publish('workspace:query', null);
  const startTransfer = (direction: TransferDirection, machine: FileClick['machine'], path: string) => {
    // A refusal is told to the user where it happens, in the plugin's main.
    void context.ui.request(direction, { machine, path, workspaceId });
  };
  // Following the workspace in front: a tab with no directory of its own starts at the workspace's, and every tab
  // learns that directory either way, since it is where its columns start.
  useEffect(() => {
    let alive = true;
    let request = 0;
    const off = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => {
      if (workspaceId !== undefined && value !== null && value.workspaceId !== workspaceId) return;
      const id = ++request;
      if (!value) { setResolution('idle'); return; }
      setResolution('loading');
      const current = () => alive && id === request;
      void requestDirectory<FileClick>(context, 'resolve', value, current).then(resolved => {
        if (!current()) return;
        if (!resolved) { setResolution('failed'); return; }
        setResolution('idle');
        tab.workspace = locationAt(machineKey(resolved.machine), resolved.path, tab.buffers);
        if (!tab.shown) show(context, tab, resolved);
        else tab.paint();
      });
    });
    queryWorkspace();
    return () => { alive = false; off(); };
  }, [context, workspaceId]);
  const directory = tab.shown;
  return <section className="file-browser" aria-label="文件选择">
    {directory
      ? <Picker key={machineKey(directory.machine)} context={context} directory={directory} workspace={tab.workspace?.path ?? ''} tab={tab}
          startTransfer={startTransfer} retryWorkspace={resolution === 'failed' ? queryWorkspace : undefined} />
      : <>
          {resolution !== 'idle' && <div className="file-header"><RefreshButton disabled={resolution === 'loading'} onClick={queryWorkspace} /></div>}
          <div className="file-message">{resolution === 'loading' ? '正在读取…' : resolution === 'failed' ? '未打开目录' : '请选择一个已连接的终端'}</div>
        </>}
    <TransferFooter context={context} workspaceId={workspaceId} />
  </section>;
}

// The click as the directory it is: a file never stays in this panel, so what a tab or a waiting workspace keeps of one
// is always a directory.
const asDirectory = (file: FileClick): Directory => ({ ...file, type: 'directory' });

// What a tab shows: a directory is its own, and a file goes to the editor, which is where it is read. A reveal's file
// rides along as `held` for the picker to seat; any other move clears it.
function show(context: UiContext, tab: Tab, file: FileClick, held?: FileClick) {
  if (file.type === 'file') {
    if (tab.resolving) {
      tab.resolving = undefined;
      tab.paint();
    }
    void context.window.publish('onclick', file);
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
  if (!knownDirectories.length) {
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
    tab.paint = () => mounted.render(<Page context={context} workspaceId={tab.key || undefined} tab={tab} />);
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
      unassigned.paint();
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
    void context.window.publish('core:show-view', { plugin: 'files' });
  };
  // A directory link clicked elsewhere is shown here rather than in the editor.
  const off = context.window.subscribe<FileClick>('onclick', (file) => {
    if (file.type !== 'directory') return;
    showInFront(asDirectory(file));
  });
  // A reveal names a file rather than its directory: the directory is shown and the file is what the picker holds.
  const offReveal = context.window.subscribe<FileClick>('files:reveal', (file) => {
    showInFront(asDirectory({ ...file, path: parentOf(file.path) }), file);
  });
  return () => { offActive(); off(); offReveal(); };
}
