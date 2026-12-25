import { defaultKeymap, history, invertedEffects } from '@codemirror/commands';
import { Compartment, MapMode, StateEffect, StateField, Text, Transaction, type EditorState, type TransactionSpec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import type { DirectoryEntry } from '@lengmoxxl/sdk';
import { useLayoutEffect, useRef } from 'react';
import { childOf, displayPath, entryText, parentOf, validEntryPath, type DirectoryChange, type DirectoryEditSnapshot, type DirectoryListing } from './shared';

export type DirectoryLocation = { machine: string; path: string; id: number; removed?: true; identitiesAfterMove?: Map<string, string> };
export type Origin = DirectoryEntry & { directory: DirectoryLocation; id: string; directoryIdentity?: string; moveOrder?: readonly number[] };
type Origins = ReadonlyMap<number, Origin>;
type DirectoryLines = { directory: DirectoryLocation; baseline: { doc: Text; origins: Origins; identity?: string }; origins: Origins };
export const originPath = ({ directory, name }: Origin) => childOf(directory.path, name);
const originFor = (directory: DirectoryLocation, entry: DirectoryEntry, directoryIdentity?: string): Origin =>
  ({ ...entry, directory, directoryIdentity, id: `${directory.id}/${entry.name}`, moveOrder: [] });
const restoreOrigins = StateEffect.define<Origins>();
const replaceLines = StateEffect.define<DirectoryLines>();
type TransferredOrigins = { removed?: ReadonlySet<number>; pasted?: Origins };
export const transferOrigins = StateEffect.define<TransferredOrigins>();
const undoHistory = new Compartment();

export function listedLines(doc: Text, directory: DirectoryLocation, listing?: DirectoryListing): DirectoryLines {
  const origins = new Map(listing?.entries.map((entry, index) => [index + 1, originFor(directory, entry, listing.identity)]));
  return { directory, baseline: { doc, origins, identity: listing?.identity }, origins };
}

export const directoryLines = StateField.define<DirectoryLines>({
  create: (state) => listedLines(state.doc, { machine: '', path: '', id: 0 }),
  update(previous, transaction) {
    let restored: Origins | undefined;
    let transfer: TransferredOrigins | undefined;
    for (const effect of transaction.effects) {
      if (effect.is(replaceLines)) return effect.value;
      if (effect.is(restoreOrigins)) restored = effect.value;
      if (effect.is(transferOrigins)) transfer = effect.value;
    }
    if (restored) return { ...previous, origins: restored };
    if (!transaction.docChanged) return previous;
    const { doc } = transaction.startState;
    const nextDoc = transaction.newDoc;
    let reordered: Map<number, Origin> | undefined;
    let matched: Set<number> | undefined;
    let linesChanged = false;
    transaction.changes.iterChanges((from, to, nextFrom, nextTo, insert) => {
      const first = doc.lineAt(from);
      linesChanged ||= insert.lines > 1 || to > first.to;
      if (transfer || insert.lines < 2 || to <= first.to) return;

      // Vim can write a reordered range back as one replacement, for example with :sort.
      const rows = new Map<string, number[]>();
      for (let number = first.number; number <= doc.lineAt(to).number; number++) {
        const line = doc.line(number);
        if (line.from < from || line.to > to || !previous.origins.has(number)) continue;
        const same = rows.get(line.text) ?? [];
        same.push(number);
        rows.set(line.text, same);
      }
      for (let number = nextDoc.lineAt(nextFrom).number; number <= nextDoc.lineAt(nextTo).number; number++) {
        const line = nextDoc.line(number);
        if (line.from < nextFrom || line.to > nextTo) continue;
        const original = rows.get(line.text)?.shift();
        if (original === undefined) continue;
        (matched ??= new Set()).add(original);
        (reordered ??= new Map()).set(number, previous.origins.get(original)!);
      }
    });
    if (!linesChanged && !transfer) return previous;

    // Keep each row's ID through filename edits and shifts caused by edits to other rows.
    const origins = new Map<number, Origin>();
    for (const [number, entry] of previous.origins) {
      if (matched?.has(number) || transfer?.removed?.has(number)) continue;
      const { from, to } = doc.line(number);
      const start = transaction.changes.mapPos(from, 1, MapMode.TrackDel);
      if (start === null || transaction.changes.mapPos(to, -1, MapMode.TrackDel) === null) continue;
      const mapped = nextDoc.lineAt(start).number;
      if (!origins.has(mapped)) origins.set(mapped, entry);
    }
    for (const [number, entry] of reordered ?? []) origins.set(number, entry);
    for (const [number, entry] of transfer?.pasted ?? []) origins.set(number, entry);
    return { ...previous, origins };
  },
});

export const directoryEditing = [
  directoryLines,
  invertedEffects.of((transaction) => {
    const before = transaction.startState.field(directoryLines).origins;
    return transaction.state.field(directoryLines).origins === before ? [] : [restoreOrigins.of(before)];
  }),
  undoHistory.of(history()),
  keymap.of(defaultKeymap),
];

export function resetBuffer(state: EditorState, lines: DirectoryLines, update: TransactionSpec = {}) {
  const cleared = state.update(update, {
    effects: [replaceLines.of(lines), undoHistory.reconfigure([])],
    annotations: Transaction.addToHistory.of(false),
  });
  return [cleared, cleared.state.update({ effects: undoHistory.reconfigure(history()) })];
}

export function bufferChanged(state: EditorState) {
  const { baseline, origins } = state.field(directoryLines);
  if (origins.size !== baseline.origins.size || !state.doc.eq(baseline.doc)) return true;
  if (origins === baseline.origins) return false;
  for (const [line, entry] of origins) if (baseline.origins.get(line)?.id !== entry.id) return true;
  return false;
}

export type PlannedChange = { directory: DirectoryLocation; directoryIdentity?: string; name: string; source?: Origin; line?: number; change: DirectoryChange };

function precedesMove(candidate: readonly number[], current: readonly number[]) {
  for (let index = 0; index < Math.min(candidate.length, current.length); index++) {
    if (candidate[index] !== current[index]) return candidate[index] < current[index];
  }
  return candidate.length < current.length;
}

export function planChanges(columns: Iterable<EditorState>, base: string): PlannedChange[] {
  const remaining = new Map<string, Origin>();
  const retained = new Set<string>();
  const changed: PlannedChange[] = [];
  const targets = new Set<string>();
  for (const state of columns) {
    if (!bufferChanged(state)) continue;
    const { directory, baseline, origins } = state.field(directoryLines);
    if (directory.removed) continue;
    const { path } = directory;
    const relative = displayPath(base, path);
    const column = entryText({ name: relative, isDirectory: relative !== '/' });
    for (const entry of baseline.origins.values()) remaining.set(entry.id, entry);
    let line = 0;
    for (const text of state.doc.iterLines()) {
      const entry = origins.get(++line);
      if (!entry && text === '') continue;
      if (entry?.directory.removed) throw new Error(`源目录已变更：${entry.directory.path}`);
      const slash = text.endsWith('/');
      const name = (slash ? text.slice(0, -1) : text).replace(/\\([\\rn])/g, (_, char) => char === 'n' ? '\n' : char === 'r' ? '\r' : '\\');
      if (!validEntryPath(name) || (entry?.isDirectory === false && slash)) throw new Error(`${column} 第 ${line} 行路径无效：${text}`);
      const destination = childOf(path, name);
      const isDirectory = entry?.isDirectory ?? slash;
      if (targets.has(destination)) throw new Error(`${column} 第 ${line} 行名称重复：${text}`);
      targets.add(destination);
      const from = entry && originPath(entry);
      if (entry && destination === from) retained.add(entry.id);
      else changed.push({ directory, directoryIdentity: baseline.identity, name, source: entry, line,
        change: { from, name: destination, isDirectory } });
    }
  }
  for (const id of retained) remaining.delete(id);
  const moves = new Map<string, PlannedChange>();
  for (const operation of changed) {
    const source = operation.source;
    if (!source || !remaining.has(source.id)) continue;
    const chosen = moves.get(source.id);
    const order = chosen?.source?.moveOrder;
    if (!chosen || (source.moveOrder && (!order || precedesMove(source.moveOrder, order)))) {
      moves.set(source.id, operation);
    }
  }
  const plan: PlannedChange[] = [];
  for (const operation of changed) {
    if (operation.source) {
      const { id } = operation.source;
      if (moves.get(id) === operation) remaining.delete(id);
      else operation.change.copy = true;
    }
    plan.push(operation);
  }
  for (const entry of remaining.values()) {
    plan.push({ directory: entry.directory, directoryIdentity: entry.directoryIdentity, name: entry.name,
      change: { name: originPath(entry), isDirectory: entry.isDirectory, remove: true } });
  }
  return plan;
}

export function hasDirectoryChanges(columns: Iterable<EditorState>, base: string) {
  try { return planChanges(columns, base).length > 0; }
  catch { return true; }
}

export function recordApplied(state: EditorState, applied: PlannedChange[], complete: boolean) {
  const previous = state.field(directoryLines);
  const directory = previous.directory;
  const origins = new Map(previous.origins);
  const originals = complete ? undefined : new Map([...previous.baseline.origins.values()].map((entry) => [entry.name, entry]));
  if (originals) {
    for (const { directory: target, name, source, change: { copy, remove } } of applied) {
      if (source?.directory === directory && !copy) originals.delete(source.name);
      if (target === directory && remove) originals.delete(name);
    }
  }
  for (const { directory: target, line, name, change: { isDirectory } } of applied) {
    if (target !== directory || line === undefined) continue;
    const entry = originFor(directory, { name, isDirectory }, previous.baseline.identity);
    origins.set(line, entry);
    originals?.set(entry.name, entry);
  }
  let baseline = { doc: state.doc, origins, identity: previous.baseline.identity };
  if (originals) {
    const ordered = new Set([...origins].sort(([left], [right]) => left - right)
      .filter(([, entry]) => entry.directory === previous.directory).map(([, entry]) => entry.name));
    for (const name of originals.keys()) ordered.add(name);
    const entries = [...ordered].flatMap((name) => {
      const entry = originals.get(name);
      return entry ? [entry] : [];
    });
    baseline = { doc: entries.length ? Text.of(entries.map(entryText)) : Text.empty,
      origins: new Map(entries.map((entry, index) => [index + 1, entry])), identity: previous.baseline.identity };
    const updates = resetBuffer(state, { ...previous, baseline, origins: baseline.origins }, {
      changes: { from: 0, to: state.doc.length, insert: baseline.doc },
    });
    updates.push(updates[1].state.update({
      changes: { from: 0, to: baseline.doc.length, insert: state.doc },
      effects: restoreOrigins.of(origins),
      selection: state.selection,
    }));
    return updates;
  }
  return resetBuffer(state, { ...previous, baseline, origins });
}

export type DirectoryReviewState =
  | { phase: 'waiting' }
  | ({ phase: 'ready' | 'applying' } & DirectoryEditSnapshot)
  | { phase: 'failed'; stage: 'preview' }
  | { phase: 'failed'; stage: 'apply'; steps: DirectoryChange[] };

export function DirectoryEditReview({ path, base, planned, state, onBack, onApply }: {
  path: string; base: string; planned: DirectoryChange[]; state: DirectoryReviewState;
  onBack: () => void; onApply: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const { phase } = state;
  const ready = phase === 'ready';
  const applying = phase === 'applying';
  const steps = 'steps' in state ? state.steps : planned;
  useLayoutEffect(() => {
    const panel = dialog.current?.closest('.sidebar-panel');
    const focus = () => (confirm.current?.disabled ? dialog.current : confirm.current)?.focus();
    focus();
    panel?.addEventListener('wangcai:shown', focus);
    return () => panel?.removeEventListener('wangcai:shown', focus);
  }, []);
  useLayoutEffect(() => {
    if (phase === 'ready' && document.activeElement === dialog.current) confirm.current?.focus();
    else if (phase === 'failed' && document.activeElement === document.body) dialog.current?.focus();
  }, [phase]);

  return <div ref={dialog} tabIndex={-1} className="file-edit-review" role="dialog" aria-label="文件变更预览">
    <strong className="file-edit-summary">文件变更预览</strong>
    {phase === 'waiting' ? <div className="file-edit-changes file-edit-problem" role="status">读取目录…</div> : <ul className="file-edit-changes">
      {steps.map((change) => {
        const destination = childOf(path, change.name);
        const shown = displayPath(base, destination);
        const key = `${change.remove ? 'remove' : 'write'}:${change.name}`;
        if (change.remove) return <li key={key}>移到废纸篓 {entryText({ ...change, name: shown })}</li>;
        if (change.from === undefined) return <li key={key}>新建 {entryText({ ...change, name: shown })}</li>;
        const source = childOf(path, change.from);
        const action = change.copy ? '复制' : parentOf(source) === parentOf(destination) ? '重命名' : '移动';
        const from = displayPath(base, source);
        return <li key={key}>{action} {entryText({ ...change, name: from })} → {entryText({ ...change, name: shown })}</li>;
      })}
    </ul>}
    {phase === 'failed' && <div className="file-edit-problem" role="status">{state.stage === 'apply' ? '应用失败' : '预览失败'}，返回编辑后可重新预览</div>}
    <div className="file-edit-footer">
      <button type="button" className="file-edit-button" title="返回编辑 (Esc 或 n)" disabled={applying} onClick={onBack}>返回<kbd aria-hidden="true">Esc</kbd></button>
      <button type="button" className="file-edit-button file-edit-primary" title="应用 (Enter 或 y)" ref={confirm} disabled={!ready} onClick={onApply}>
        {applying ? '正在应用…' : <>应用<kbd aria-hidden="true">Enter</kbd></>}
      </button>
    </div>
  </div>;
}
