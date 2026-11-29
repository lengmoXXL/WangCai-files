import { useEffect, useRef, useState } from 'react';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { TransferState, TransferStatus } from './shared';

function bytes(value: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(index && value < 10 ? 1 : 0)} ${units[index]}`;
}

function transferMessage(message: string, paused = false) {
  const text = message.replace(/^Error invoking remote method 'wangcai:invoke': (?:Error: )?/, '');
  if (text === 'Machine is not connected.' || text === 'Disconnected. Reconnecting…' || text === 'Connection lost; input was not replayed.') {
    return paused ? '连接已断开，重连后可继续传输' : '连接已断开，请重连后重试';
  }
  return text;
}

export function TransferFooter({ context, notice, onAction }: {
  context: UiContext;
  notice: string;
  onAction: (action: 'pause' | 'resume' | 'discard') => void;
}) {
  const [transfer, setTransfer] = useState<TransferState>(null);
  const [expandedPath, setExpandedPath] = useState('');
  const footer = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  function returnFocus() {
    const panel = footer.current?.closest<HTMLElement>('.sidebar-panel');
    const review = panel?.querySelector<HTMLElement>('.file-edit-review');
    const target = review?.querySelector<HTMLElement>('.file-edit-primary:not(:disabled)') ?? review ??
      panel?.querySelector<HTMLInputElement>('.file-search input') ?? panel;
    target?.focus();
  }
  useEffect(() => {
    let current = true;
    let received = false;
    const off = context.ui.subscribe<TransferStatus | null>('transfer', (value) => {
      received = true;
      const phase = value?.phase;
      if ((!value && footer.current?.contains(document.activeElement)) ||
        ((phase === 'saving' || phase === 'done' || phase === 'discarded') && controls.current?.contains(document.activeElement))) returnFocus();
      if (!value) setExpandedPath('');
      setTransfer(value);
    });
    void context.ui.request<TransferState>('transfer-status').then((value) => {
      if (current && !received) setTransfer(value);
    }).catch(() => undefined);
    return () => { current = false; off(); };
  }, [context]);

  if (!transfer || 'notice' in transfer) {
    const message = notice || transfer?.notice;
    return message ? <div className="file-transfer file-transfer-problem" role="alert">{transferMessage(message)}</div> : null;
  }
  const { direction, phase, name, total, path, destination, destinationMachine } = transfer;
  const upload = direction === 'upload';
  const label = upload ? '上传' : '下载';
  const finished = phase === 'done' || phase === 'discarded';
  const paused = phase === 'paused';
  const discarding = phase === 'discarding';
  const canAct = phase === 'running' || paused;
  const phaseLabel = {
    preparing: `准备${label}`, running: `正在${label}`, pausing: `正在暂停${label}`,
    paused: `${label}已暂停`, saving: '正在保存', discarding: `正在放弃${label}`, discarded: `${label}已放弃`, done: `${label}完成`,
  }[phase];
  const location = destinationMachine ? `${destinationMachine} · ${destination}` : destination;
  const parts = destination.split('/').filter(Boolean);
  const shortPath = `${parts.length > 2 ? '…/' : '/'}${parts.slice(-2).join('/')}`;
  const expanded = expandedPath === location;
  const message = (finished ? '' : notice) || transfer.problem;
  const transferred = transfer.bytes;
  return <div className="file-transfer" ref={footer} onKeyDown={(event) => {
    if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    returnFocus();
  }}>
    <div className="file-transfer-heading" role={finished ? 'status' : undefined}>
      <span>{phaseLabel}</span>
      <span className="file-transfer-name" title={path ?? name}>{name}</span>
      {upload ? <button className="file-transfer-target file-edit-button" type="button" title={location} aria-expanded={expanded}
        onClick={() => setExpandedPath(expanded ? '' : location)}>→ {destinationMachine ? `${destinationMachine} · ` : ''}{shortPath}</button>
        : <span className="file-transfer-target" title={location}>→ Downloads</span>}
    </div>
    {expanded && <div className="file-transfer-path">{location}</div>}
    {!finished && <div className="file-transfer-row" ref={controls}>
      {total !== undefined && transferred === undefined
        ? <span className="file-transfer-checkpoint">{paused ? '继续时检查进度 · ' : discarding ? '' : '正在检查进度 · '}{bytes(total)}</span>
        : <>
          <progress aria-label={`${label}进度`} max={Math.max(total ?? 1, 1)} value={total === undefined ? undefined : total === 0 ? 1 : transferred} />
          {total !== undefined && transferred !== undefined && <span className="file-transfer-bytes">{bytes(transferred)} / {bytes(total)}</span>}
        </>}
      {(paused || discarding) && <button className="file-edit-button" type="button" aria-disabled={discarding || undefined} onClick={() => {
        if (paused) onAction('discard');
      }}>放弃</button>}
      {phase !== 'saving' && <button className={`file-edit-button${paused ? ' file-edit-primary' : ''}`} type="button" aria-disabled={!canAct || undefined} onClick={() => {
        if (canAct) onAction(paused ? 'resume' : 'pause');
      }}>{paused || discarding ? '继续' : '暂停'}</button>}
    </div>}
    {message && <div className="file-transfer-problem" role="alert">{transferMessage(message, paused)}</div>}
  </div>;
}
