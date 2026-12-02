import { useEffect, useState } from 'react';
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
  useEffect(() => {
    let current = true;
    let received = false;
    const off = context.ui.subscribe<TransferStatus | null>('transfer', (value) => {
      received = true;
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
    running: label, saving: '正在保存', done: `${label}完成`, failed: `${label}失败`,
  }[phase];
  const prefix = destinationMachine ? `${destinationMachine} · ` : '';
  const location = prefix + destination;
  const parts = destination.split('/').filter(Boolean);
  const shortPath = `${parts.length > 2 ? '…/' : '/'}${parts.slice(-2).join('/')}`;
  const target = upload ? prefix + shortPath : 'Downloads';
  const message = transfer.problem || (finished ? '' : notice);
  return <div className="file-transfer">
    <div className="file-transfer-heading" role={finished ? 'status' : undefined}>
      <span>{phaseLabel}</span>
      <span className="file-transfer-name" title={path ?? name}>{name}</span>
      <span className="file-transfer-target" title={location}>→ {target}</span>
    </div>
    {!finished && <div className="file-transfer-row">
      <progress aria-label={`${label}进度`} max={Math.max(total ?? 1, 1)} value={progressValue} />
      {showBytes && <span className="file-transfer-bytes">{bytes(transferred)} / {bytes(total)}</span>}
    </div>}
    {message && <div className="file-transfer-problem" role="alert">{transferMessage(message)}</div>}
  </div>;
}
