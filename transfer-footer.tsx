import { useEffect, useRef, useState } from 'react';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { TransferStatus } from './shared';

function bytes(value: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(index && value < 10 ? 1 : 0)} ${units[index]}`;
}

function transferMessage(message: string) {
  const text = message.replace(/^Error invoking remote method 'wangcai:invoke': (?:Error: )?/, '');
  for (const disconnected of ['Machine is not connected.', 'Disconnected. Reconnecting…', 'Connection lost; input was not replayed.']) {
    if (text === disconnected || text.startsWith(`${disconnected}。`)) return `连接已断开，请重连后重试${text.slice(disconnected.length)}`;
  }
  return text;
}

export function TransferFooter({ context, notice }: {
  context: UiContext;
  notice: string;
}) {
  const [transfer, setTransfer] = useState<TransferStatus | null>(null);
  const [expandedPath, setExpandedPath] = useState('');
  const footer = useRef<HTMLDivElement>(null);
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
      if (!value) {
        if (footer.current?.contains(document.activeElement)) returnFocus();
        setExpandedPath('');
      }
      setTransfer(value);
    });
    void context.ui.request<TransferStatus | null>('transfer-status').then((value) => {
      if (current && !received) setTransfer(value);
    }).catch(() => undefined);
    return () => { current = false; off(); };
  }, [context]);

  if (!transfer) {
    return notice ? <div className="file-transfer file-transfer-problem" role="alert">{transferMessage(notice)}</div> : null;
  }
  const { direction, phase, name, bytes: transferred, total, path, destination, destinationMachine } = transfer;
  const upload = direction === 'upload';
  const label = upload ? '上传' : '下载';
  const showBytes = phase === 'running' && total !== undefined;
  const progressValue = showBytes ? (total === 0 ? 1 : transferred) : undefined;
  const finished = phase === 'done' || phase === 'failed';
  const phaseLabel = {
    running: `正在${label}`, saving: '正在保存', done: `${label}完成`, failed: `${label}失败`,
  }[phase];
  const location = destinationMachine ? `${destinationMachine} · ${destination}` : destination;
  const parts = destination.split('/').filter(Boolean);
  const shortPath = `${parts.length > 2 ? '…/' : '/'}${parts.slice(-2).join('/')}`;
  const expanded = expandedPath === location;
  const message = transfer.problem || (finished ? '' : notice);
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
    {!finished && <div className="file-transfer-row">
      <progress aria-label={`${label}进度`} max={Math.max(total ?? 1, 1)} value={progressValue} />
      {showBytes && <span className="file-transfer-bytes">{bytes(transferred)} / {bytes(total)}</span>}
    </div>}
    {message && <div className="file-transfer-problem" role="alert">{transferMessage(message)}</div>}
  </div>;
}
