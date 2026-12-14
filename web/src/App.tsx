import {
  ArrowDownToLine,
  ArrowLeftRight,
  Check,
  CircleAlert,
  Copy,
  File as FileIcon,
  LoaderCircle,
  Link as LinkIcon,
  Upload,
  X,
} from 'lucide-react';
import {
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { TransferEngine, formatBytes, type TransferView } from './lib/engine';
import { readRoomRoute, roomUrl, syncRoomUrl, type RoomRoute } from './lib/room-url';
import { MAX_FILES } from './lib/protocol';
import { SupportTools } from './SupportTools';

type TransferFile = TransferView['files'][number];

function FileList({
  view,
  onDownload,
  selectedIds,
  onSelect,
  onRetry,
  onReselect,
  canReselect,
  onRemove,
  canRemove,
  currentBatchIds,
}: {
  view: TransferView;
  onDownload: (id: string) => void;
  selectedIds?: ReadonlySet<string>;
  onSelect?: (id: string, checked: boolean) => void;
  onRetry?: (id: string) => void;
  onReselect?: (id: string) => void;
  canReselect?: boolean;
  onRemove?: (id: string) => void;
  canRemove?: boolean;
  currentBatchIds?: readonly string[];
}) {
  if (view.files.length === 0) return null;

  const labels: Record<TransferFile['status'], string> = {
    pending: view.role === 'receiver' ? '等待接收' : '待发送',
    reselect: '待重新选择',
    sending: '发送中',
    receiving: '接收中',
    received: view.role === 'sender' ? '对方已接收' : '已接收',
    'download-requested': '已请求保存',
    failed: '传输失败',
    cancelled: '已取消',
    rejected: view.role === 'sender' ? '对方已拒收' : '已拒收',
    skipped: '未选择',
  };
  const currentIds = new Set(view.incomingIds);
  const latestIds = new Set(currentBatchIds ?? view.incomingIds);
  const orderedFiles = view.role === 'receiver' && latestIds.size > 0
    ? [...view.files.filter((file) => latestIds.has(file.id)), ...view.files.filter((file) => !latestIds.has(file.id))]
    : view.files;
  const canRetry = view.phase === 'ready';

  return (
    <ul className="file-list" aria-label="文件列表">
      {orderedFiles.map((file) => {
        const active = file.status === 'sending' || file.status === 'receiving';
        const progress = Math.min(file.size, Math.max(0, file.progress));
        const complete = file.status === 'received' || file.status === 'download-requested';
        const selectable = view.incoming && currentIds.has(file.id) && Boolean(onSelect);
        const checked = selectedIds?.has(file.id) ?? false;
        const retryable = ['failed', 'cancelled', 'skipped', 'rejected'].includes(file.status);
        return (
          <li
            className={`file-row${selectable ? ' is-selectable' : ''}`}
            key={file.id}
            data-testid={`file-row-${file.id}`}
            data-file-name={file.name}
          >
            {selectable ? (
              <label className="file-select-control">
                <input
                  type="checkbox"
                  data-testid={`file-select-${file.id}`}
                  aria-label={`接收 ${file.name}`}
                  checked={checked}
                  onChange={(event) => onSelect?.(file.id, event.target.checked)}
                />
              </label>
            ) : <FileIcon className="file-icon" size={20} aria-hidden="true" />}
            <div className="file-detail">
              <div className="file-name">{file.name}</div>
              <div className="file-meta">
                {!active && <span>{formatBytes(file.size)}</span>}
                <span className="file-state">
                  {complete && <Check size={13} aria-hidden="true" />}
                  {selectable && !checked ? '未选择' : complete && view.role === 'sender' && file.peerDeviceName ? `${file.peerDeviceName} 已接收` : labels[file.status]}
                </span>
                {file.peerDeviceName && (view.role === 'receiver' || !complete) && <span className="file-peer">{view.role === 'receiver' ? '来自 ' : '发送给 '}{file.peerDeviceName}</span>}
              </div>
              {active && (
                <div className="file-progress">
                  <progress
                    max={file.size || 1}
                    value={progress}
                    aria-label={`${file.name}传输进度`}
                  />
                  <span>{formatBytes(progress)} / {formatBytes(file.size)}</span>
                </div>
              )}
              {file.error && <p className="file-error">{file.error}</p>}
            </div>
            <div className="file-actions">
            {file.downloadUrl ? (
              <a
                className="button button-small button-secondary file-action"
                href={file.downloadUrl}
                download={file.name}
                data-testid="download-button"
                aria-label={`保存文件 ${file.name}`}
                onClick={() => onDownload(file.id)}
              >
                <ArrowDownToLine size={15} aria-hidden="true" />
                保存文件
              </a>
            ) : view.role === 'sender' && retryable && onRetry ? (
              <button
                className="button button-small button-secondary file-action"
                type="button"
                data-testid={`retry-file-${file.id}`}
                disabled={!canRetry}
                onClick={() => onRetry(file.id)}
              >
                {file.status === 'skipped' || file.status === 'rejected' ? '重新发送' : '重试'}
              </button>
            ) : view.role === 'sender' && file.status === 'reselect' && onReselect ? (
              <button
                className="button button-small button-secondary file-action"
                type="button"
                data-testid={`reselect-file-${file.id}`}
                disabled={!canReselect}
                onClick={() => onReselect(file.id)}
              >
                重新选择
              </button>
            ) : null}
            {view.role !== 'receiver' && ['pending', 'reselect'].includes(file.status) && !file.downloadUrl && onRemove && (
              <button
                className="button button-small button-quiet file-action"
                type="button"
                data-testid={`remove-file-${file.id}`}
                aria-label={`从待发列表移除 ${file.name}`}
                disabled={!canRemove}
                onClick={() => onRemove(file.id)}
              >
                移除
              </button>
            )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function phaseText(view: TransferView) {
  if (view.incoming) return '收到文件，请确认接收';
  if (view.phase === 'transferring' && view.role === 'sender' && !view.files.some((file) => file.status === 'sending')) return '等待对方接收文件';
  switch (view.phase) {
    case 'creating': return '正在创建房间';
    case 'joining': return '正在加入房间';
    case 'restoring': return '正在恢复房间';
    case 'reconnecting': return '等待重新连接';
    case 'waiting': return '等待对方输入房间码';
    case 'waiting-peer': return '等待新成员加入';
    case 'connecting': return '正在连接对方';
    case 'ready': return '可以传输文件';
    case 'transferring': return view.incoming ? '收到文件，请确认接收' : '正在传输文件';
    case 'closed': return '已离开房间';
    case 'error': return '连接发生问题';
    default: return '';
  }
}

export default function App() {
  const [entryRoute] = useState(() => readRoomRoute());
  const engine = useMemo(() => new TransferEngine(), []);
  const view = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const [joinCode, setJoinCode] = useState(entryRoute.kind === 'room' ? entryRoute.code : '');
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [navigationTarget, setNavigationTarget] = useState<string | null>(null);
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<'end' | 'clear' | 'history' | null>(null);
  const [clearing, setClearing] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [selectedIncoming, setSelectedIncoming] = useState<Set<string>>(() => new Set());
  const [currentBatchIds, setCurrentBatchIds] = useState<string[]>([]);
  const selectAll = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const reselectTargets = useRef<string[] | undefined>(undefined);
  const endDialog = useRef<HTMLDialogElement>(null);
  const keepFilesButton = useRef<HTMLButtonElement>(null);

  useEffect(() => () => engine.dispose(), [engine]);
  useEffect(() => {
    if (!copied && !copiedLink) return;
    const timeout = window.setTimeout(() => { setCopied(false); setCopiedLink(false); }, 2000);
    return () => window.clearTimeout(timeout);
  }, [copied, copiedLink]);
  useEffect(() => {
    setCopied(false);
    setCopiedLink(false);
    setCopyError('');
    setCurrentBatchIds([]);
    if (!view.code) { setNavigationTarget(null); setNavigationError(null); }
  }, [view.code]);
  useEffect(() => {
    function navigate(route: RoomRoute) {
      const current = engine.getSnapshot();
      if (current.code && current.role) {
        if (route.kind === 'room' && route.code === current.code) return;
        syncRoomUrl(current.code);
        if (route.kind === 'invalid') setNavigationError('房间链接无效，已保留当前房间。');
        else { setNavigationTarget(route.kind === 'room' ? route.code : ''); setNavigationError(null); }
        return;
      }
      if (route.kind === 'invalid') { setNavigationError('房间链接无效，请检查网址或输入 8 位房间码。'); return; }
      if (route.kind === 'room') { setJoinCode(route.code); void engine.joinRoom(route.code); }
    }
    // 构造器先恢复已有身份；保留用户打开的另一个链接，不能静默吞掉切房意图。
    const current = engine.getSnapshot();
    if (current.code && (entryRoute.kind === 'invalid' || (entryRoute.kind === 'room' && entryRoute.code !== current.code))) navigate(entryRoute);
    const onNavigation = () => navigate(readRoomRoute());
    window.addEventListener('hashchange', onNavigation);
    window.addEventListener('popstate', onNavigation);
    return () => { window.removeEventListener('hashchange', onNavigation); window.removeEventListener('popstate', onNavigation); };
  }, [engine, entryRoute]);
  useEffect(() => {
    const dialog = endDialog.current;
    setDialogError('');
    if (confirmAction && dialog && !dialog.open) {
      dialog.showModal();
      keepFilesButton.current?.focus();
    } else if (!confirmAction && dialog?.open) dialog.close();
  }, [confirmAction]);

  const busy = ['creating', 'joining', 'restoring'].includes(view.phase);
  const hasRoom = Boolean(view.role && view.code);
  const transferring = view.phase === 'transferring';
  const ended = view.phase === 'closed' || view.phase === 'error';
  const canSelect = !busy && !transferring && (!hasRoom || (view.role !== 'receiver' && !ended));
  const needsReselect = view.files.some((file) => file.status === 'reselect');
  const pendingFiles = view.files.filter((file) => file.status === 'pending');
  const retryFiles = view.files.filter((file) => file.status === 'failed' || file.status === 'cancelled');
  const pendingBatch = pendingFiles.slice(0, MAX_FILES);
  const retryBatch = retryFiles.slice(0, MAX_FILES);
  const canSend = view.phase === 'ready' && pendingBatch.length > 0;
  const canRetryFiles = view.phase === 'ready' && retryBatch.length > 0;
  const canClearHistory = !busy && !transferring && !view.incoming;
  const totalBytes = view.files.reduce((total, file) => total + file.size, 0);
  const incomingKey = view.incomingIds.join('|');
  const incomingFiles = view.files.filter((file) => view.incomingIds.includes(file.id));
  const chosenFiles = incomingFiles.filter((file) => selectedIncoming.has(file.id));
  const chosenBytes = chosenFiles.reduce((total, file) => total + file.size, 0);
  const allChosen = incomingFiles.length > 0 && chosenFiles.length === incomingFiles.length;
  const resultCounts = [
    [view.role === 'sender' ? '对方已接收' : '已接收', view.files.filter((file) => file.status === 'received' || file.status === 'download-requested').length],
    ['失败', view.files.filter((file) => file.status === 'failed').length],
    ['已取消', view.files.filter((file) => file.status === 'cancelled').length],
    ['未选择', view.files.filter((file) => file.status === 'skipped').length],
    ['已拒收', view.files.filter((file) => file.status === 'rejected').length],
  ] as const;
  const resultSummary = resultCounts.filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}`).join(' · ');
  const allReceived = view.files.length > 0 && view.files.every(file => file.status === 'received' || file.status === 'download-requested');
  const notReceived = resultCounts[3][1] + resultCounts[4][1];
  const equivalentResultNotice = `本批已接收 ${resultCounts[0][1]} 个${resultCounts[1][1] ? `，失败 ${resultCounts[1][1]} 个` : ''}${notReceived ? `，未接收 ${notReceived} 个` : ''}。`;
  // 只合并与现有汇总完全相同的结果；历史与本批不同或附带待发信息时保留原提示。
  const redundantResultNotice = view.phase === 'ready' && Boolean(resultSummary) && !allReceived && resultCounts[2][1] === 0 && view.notice === equivalentResultNotice;
  const hasReceivedFiles = view.role === 'receiver' && view.files.some((file) => file.downloadUrl);
  const hasVolatileFiles = view.role === 'receiver' && view.files.some((file) => file.downloadUrl && !file.recoverable);
  const canRetryConnection = hasRoom && ['reconnecting', 'error'].includes(view.phase);
  const showTransferActions = (view.role === 'sender' && !transferring && !ended)
    || (view.role === 'receiver' && view.incoming && !ended)
    || (view.role === 'receiver' && view.files.length > 0)
    || (transferring && !view.incoming)
    || hasReceivedFiles || canRetryConnection;

  useEffect(() => {
    const input = fileInput.current;
    if (!input) return;
    const cancelled = () => { reselectTargets.current = undefined; };
    input.addEventListener('cancel', cancelled);
    return () => input.removeEventListener('cancel', cancelled);
  }, [hasRoom, view.role]);

  useEffect(() => {
    setSelectedIncoming(view.incoming ? new Set(view.incomingIds) : new Set());
    if (view.incoming) setCurrentBatchIds(view.incomingIds);
  }, [view.incoming, incomingKey]);
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = chosenFiles.length > 0 && !allChosen;
  }, [chosenFiles.length, allChosen]);

  useEffect(() => {
    if (!transferring && !hasVolatileFiles) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [transferring, hasVolatileFiles]);

  function openFilePicker(targets?: string[]) {
    // 每个入口都明确覆盖上次模式，取消系统选择后也不会污染普通添加。
    reselectTargets.current = targets?.length ? [...targets] : undefined;
    fileInput.current?.click();
  }

  function chooseFiles(event: ChangeEvent<HTMLInputElement>) {
    const targets = reselectTargets.current;
    reselectTargets.current = undefined;
    if (event.target.files?.length) engine.selectFiles(Array.from(event.target.files), targets);
    // 重选同一份文件也要触发 change。
    event.target.value = '';
  }

  function dropFiles(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    reselectTargets.current = undefined;
    if (canSelect && event.dataTransfer.files.length) {
      engine.selectFiles(Array.from(event.dataTransfer.files));
    }
  }

  function join(event: FormEvent) {
    event.preventDefault();
    if (!busy && joinCode.length === 8) void engine.joinRoom(joinCode);
  }

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(view.code);
      setCopied(true);
      setCopiedLink(false);
      setCopyError('');
    } catch {
      setCopyError('未能复制，请手动选择房间码。');
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(roomUrl(view.code, location.href));
      setCopiedLink(true); setCopied(false); setCopyError('');
    } catch { setCopyError('未能复制链接，可从地址栏手动复制。'); }
  }

  function leave() {
    reselectTargets.current = undefined;
    if (hasReceivedFiles || transferring) setConfirmAction('end');
    else engine.leave();
  }

  async function confirmDialogAction() {
    if (clearing) return;
    if (confirmAction === 'clear' || confirmAction === 'history') {
      setClearing(true);
      setDialogError('');
      try {
        if (confirmAction === 'history') {
          reselectTargets.current = undefined;
          await engine.clearHistory();
        }
        else await engine.clearReceived();
        setConfirmAction(null);
      } catch {
        setDialogError(confirmAction === 'history' ? '未能清除记录，请重试。' : '未能清除接收文件，请重试。');
      } finally {
        setClearing(false);
      }
    } else {
      setConfirmAction(null);
      engine.leave();
    }
  }

  const selector = (
    <>
      <input
        ref={fileInput}
        className="visually-hidden"
        type="file"
        multiple
        tabIndex={-1}
        aria-label="选择要发送的文件"
        data-testid="file-input"
        onChange={chooseFiles}
        disabled={!canSelect}
      />
      {view.files.length > 0 ? (
        <div className="files-toolbar">
          <span className="muted">{view.files.length} 个文件 · {formatBytes(totalBytes)}</span>
          <div className="files-toolbar-actions">
            <button
              className="button button-small button-quiet"
              type="button"
              data-testid="clear-history"
              disabled={!canClearHistory}
              onClick={() => setConfirmAction('history')}
            >
              清除记录
            </button>
            <button
              className="button button-small button-secondary"
              type="button"
              data-testid="reselect-files"
              onClick={() => openFilePicker(needsReselect ? view.files.filter((file) => file.status === 'reselect').map((file) => file.id) : undefined)}
              disabled={!canSelect}
            >
              {needsReselect ? '重新选择文件' : '添加文件'}
            </button>
          </div>
        </div>
      ) : (
        <div
          className={`file-picker${dragging ? ' is-dragging' : ''}`}
          onDragOver={(event) => {
            event.preventDefault();
            if (canSelect) setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={dropFiles}
        >
          <Upload size={27} strokeWidth={1.5} aria-hidden="true" />
          <button
            className="button button-secondary"
            type="button"
            disabled={!canSelect}
            onClick={() => openFilePicker()}
          >
            选择文件
          </button>
          <span className="drop-hint">或拖入文件</span>
        </div>
      )}
    </>
  );

  return (
    <div className="app-shell">
      <header className="site-header">
        <div className="header-content">
          <a
            className="brand"
            href="/"
            aria-label="quick-transfer 首页"
            onClick={(event) => {
              if (hasRoom) {
                event.preventDefault();
                leave();
              }
            }}
          >
            <ArrowLeftRight size={19} strokeWidth={1.8} aria-hidden="true" />
            <span>quick-transfer</span>
          </a>
        </div>
      </header>

      <main className="workspace">
        <div className="page-heading">
          <h1>文件快传</h1>
          <p>单个文件最多 300 MB，传输时双方保持网页打开。</p>
        </div>

        {(navigationError || view.error) && (
          <div className="message message-error" role="alert">
            <CircleAlert size={18} aria-hidden="true" />
            <span>{navigationError || view.error}</span>
            <button className="icon-button" type="button" aria-label="关闭错误提示" onClick={() => { setNavigationError(null); engine.clearError(); }}>
              <X size={17} aria-hidden="true" />
            </button>
          </div>
        )}
        {navigationTarget !== null && hasRoom && (
          <div className="message message-notice" role="status" data-testid="room-navigation-note">
            <span>当前仍在房间 {view.code}。请先离开当前房间{navigationTarget ? <>，或<a href={roomUrl(navigationTarget, location.href)} target="_blank" rel="noopener noreferrer" data-testid="open-room-link">在新标签页打开房间 {navigationTarget}</a></> : '再返回首页'}。</span>
            <button className="icon-button" type="button" aria-label="关闭房间导航提示" onClick={() => setNavigationTarget(null)}><X size={17} aria-hidden="true" /></button>
          </div>
        )}
        {view.notice && !redundantResultNotice && !['等待对方接收。', '等待对方选择接收文件。'].includes(view.notice) && <p className="message message-notice" role="status">{view.notice}</p>}

        {!hasRoom ? (
          <div className="setup-grid">
            <section className="send-setup" aria-labelledby="send-heading">
              <h2 id="send-heading">发送文件</h2>
              {selector}
              <FileList view={view} onDownload={(id) => engine.downloadRequested(id)} onRemove={(id) => engine.removePendingFile(id)} canRemove={canSelect} />
              <div className="setup-actions">
                <button
                  className="button button-primary"
                  type="button"
                  data-testid="create-room"
                  disabled={busy}
                  onClick={() => void engine.createRoom()}
                >
                  {view.phase === 'creating' && <LoaderCircle className="spinner" size={16} aria-hidden="true" />}
                  {view.phase === 'creating' ? '正在创建…' : '创建房间'}
                </button>
              </div>
            </section>
            <section className="receive-setup" aria-labelledby="receive-heading">
              <h2 id="receive-heading">接收文件</h2>
              <form onSubmit={join}>
                <label htmlFor="room-code">房间码</label>
                <input
                  id="room-code"
                  name="room-code"
                  className="room-input"
                  value={joinCode}
                  placeholder="输入 8 位房间码"
                  inputMode="numeric"
                  pattern="[0-9]{8}"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={8}
                  data-testid="room-code"
                  disabled={busy}
                  onChange={(event) => setJoinCode(event.target.value.replace(/\D/g, '').slice(0, 8))}
                />
                <button
                  className="button button-secondary join-button"
                  type="submit"
                  disabled={busy || joinCode.length !== 8}
                  data-testid="join-room"
                >
                  {view.phase === 'joining' && <LoaderCircle className="spinner" size={16} aria-hidden="true" />}
                  {view.phase === 'joining' ? '正在加入…' : '加入房间'}
                </button>
              </form>
            </section>
          </div>
        ) : (
          <section className="live-room" aria-label="当前传输房间">
            <div className="room-header">
              <div>
                <div className="room-label">房间码</div>
                <div className="room-code-line">
                  <span className="room-code" data-testid="room-code-display">{view.code}</span>
                  <button
                    className="button button-small button-quiet"
                    type="button"
                    onClick={() => void copyCode()}
                    aria-label={copied ? '已复制房间码' : '复制房间码'}
                  >
                    {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                    {copied ? '已复制' : '复制'}
                  </button>
                  <button className="button button-small button-quiet" type="button" data-testid="copy-room-link" onClick={() => void copyLink()} aria-label={copiedLink ? '已复制房间链接' : '复制房间链接'}>
                    {copiedLink ? <Check size={15} aria-hidden="true" /> : <LinkIcon size={15} aria-hidden="true" />}
                    {copiedLink ? '已复制链接' : '复制链接'}
                  </button>
                </div>
                {copyError && <p className="inline-note" role="status">{copyError}</p>}
              </div>
              <button
                className="button button-small button-secondary"
                type="button"
                data-testid="leave-room"
                onClick={leave}
              >
                {ended ? '重新开始' : '离开房间'}
              </button>
            </div>

            <dl className="room-devices" aria-label="临时设备名">
              <div>
                <dt>你</dt>
                <dd data-testid="local-device-name">{view.localDeviceName}</dd>
              </div>
              <div>
                <dt>对方</dt>
                <dd data-testid="peer-device-name">{view.peerDeviceName ?? '等待对方加入'}</dd>
              </div>
            </dl>

            <div className="connection-status" role="status" aria-live="polite">
              {['waiting', 'connecting', 'restoring', 'reconnecting'].includes(view.phase) && <LoaderCircle className="spinner" size={15} aria-hidden="true" />}
              {view.phase === 'ready' && <Check size={15} aria-hidden="true" />}
              <span>{phaseText(view)}</span>
              {view.mode === 'direct' && <span className="connection-mode" data-testid="connection-mode">直连</span>}
              {view.mode === 'relay' && <span className="connection-mode" data-testid="connection-mode">加密中转</span>}
            </div>

            {(view.role === 'sender' || view.files.length > 0 || view.phase === 'ready') && <div className="transfer-body">
              <div className="section-heading">
                <h2>{view.role === 'sender' ? '发送文件' : '接收文件'}</h2>
                {view.role === 'receiver' && view.files.length > 0 && (
                  <span className="muted">{view.files.length} 个文件 · {formatBytes(totalBytes)}</span>
                )}
              </div>
              {view.role === 'sender' && selector}
              {view.incoming && (
                <div className="receive-selection">
                  <label className="select-all-control">
                    <input
                      ref={selectAll}
                      type="checkbox"
                      checked={allChosen}
                      data-testid="select-all-files"
                      onChange={(event) => setSelectedIncoming(event.target.checked ? new Set(view.incomingIds) : new Set())}
                    />
                    全选
                  </label>
                  <span className="muted" data-testid="receive-selection-summary">已选 {chosenFiles.length} / {incomingFiles.length} 个</span>
                </div>
              )}
              {resultSummary && !allReceived && <p className="transfer-summary" data-testid="transfer-summary" role="status">{resultSummary}</p>}
              <FileList
                view={view}
                onDownload={(id) => engine.downloadRequested(id)}
                selectedIds={selectedIncoming}
                currentBatchIds={currentBatchIds}
                onSelect={(id, checked) => setSelectedIncoming((previous) => {
                  const next = new Set(previous);
                  if (checked) next.add(id); else next.delete(id);
                  return next;
                })}
                onRetry={(id) => void engine.send([id])}
                onReselect={(id) => openFilePicker([id])}
                canReselect={canSelect}
                onRemove={(id) => engine.removePendingFile(id)}
                canRemove={canSelect}
              />
              {view.role === 'receiver' && view.files.length === 0 && view.phase === 'ready' && (
                <div className="waiting-files">等待发送方发送文件</div>
              )}
            </div>}

            {showTransferActions && <div className="transfer-actions">
              {canRetryConnection && (
                <button
                  className="button button-secondary"
                  type="button"
                  data-testid="retry-connection"
                  disabled={busy}
                  onClick={() => void engine.retryConnection()}
                >
                  重新连接
                </button>
              )}
              {view.role === 'sender' && !transferring && !ended && (
                <>
                  {(pendingFiles.length > 0 || retryFiles.length === 0) && (
                    <div className="batch-action">
                      <button
                        className="button button-primary"
                        type="button"
                        data-testid="send-files"
                        disabled={!canSend}
                        onClick={() => void engine.send(pendingBatch.map((file) => file.id))}
                      >
                        {pendingBatch.length > 0 ? `${pendingFiles.length > MAX_FILES ? `发送前 ${MAX_FILES} 个` : `发送 ${pendingBatch.length} 个文件`} · ${formatBytes(pendingBatch.reduce((total, file) => total + file.size, 0))}` : '发送文件'}
                      </button>
                      {pendingFiles.length > MAX_FILES && <span className="muted">其余 {pendingFiles.length - MAX_FILES} 个保留待发送</span>}
                    </div>
                  )}
                  {retryFiles.length > 0 && (
                    <div className="batch-action">
                      <button
                        className={`button ${pendingFiles.length > 0 ? 'button-secondary' : 'button-primary'}`}
                        type="button"
                        data-testid="retry-failed"
                        disabled={!canRetryFiles}
                        onClick={() => void engine.send(retryBatch.map((file) => file.id))}
                      >
                        {retryFiles.length > MAX_FILES ? `重试前 ${MAX_FILES} 个` : `重试未完成（${retryBatch.length}）`}
                      </button>
                      {retryFiles.length > MAX_FILES && <span className="muted">其余 {retryFiles.length - MAX_FILES} 个仍待重试</span>}
                    </div>
                  )}
                </>
              )}
              {view.role === 'receiver' && view.incoming && !ended && (
                <>
                  <button
                    className="button button-primary"
                    type="button"
                    data-testid="accept-transfer"
                    disabled={chosenFiles.length === 0}
                    onClick={() => void engine.accept(chosenFiles.map((file) => file.id))}
                  >
                    接收 {chosenFiles.length} 个文件 · {formatBytes(chosenBytes)}
                  </button>
                  <button
                    className="button button-secondary"
                    type="button"
                    data-testid="reject-transfer"
                    onClick={() => engine.reject()}
                  >
                    拒收
                  </button>
                </>
              )}
              {transferring && !view.incoming && (
                <button
                  className="button button-secondary"
                  type="button"
                  data-testid="cancel-transfer"
                  onClick={() => engine.cancel()}
                >
                  取消传输
                </button>
              )}
              {hasReceivedFiles && !view.incoming && ['ready', 'closed', 'waiting-peer', 'reconnecting'].includes(view.phase) && (
                <button
                  className="button button-quiet"
                  type="button"
                  data-testid="clear-received"
                  onClick={() => setConfirmAction('clear')}
                >
                  清除已接收文件
                </button>
              )}
              {view.role === 'receiver' && view.files.length > 0 && !transferring && !view.incoming && (
                <button
                  className="button button-quiet"
                  type="button"
                  data-testid="clear-history"
                  disabled={!canClearHistory}
                  onClick={() => setConfirmAction('history')}
                >
                  清除记录
                </button>
              )}
              {view.role === 'receiver' && view.files.some((file) => file.downloadUrl) && (
                <span className="save-note" data-testid="save-note">{hasVolatileFiles ? '请逐项保存文件。内存副本无法跨刷新保留；离开会清除本页接收文件。' : '请逐项保存文件，离开房间后本页接收的文件将被清除。'}</span>
              )}
            </div>}
          </section>
        )}
      </main>

      <footer className="site-footer">
        <a href="/help.html" target="_blank" rel="noopener noreferrer">使用帮助</a>
        <a href="/privacy.html" target="_blank" rel="noopener noreferrer">隐私说明</a>
        <SupportTools view={view} />
      </footer>

      <dialog
        ref={endDialog}
        className="end-dialog"
        aria-labelledby="end-heading"
        aria-describedby="end-description"
        onCancel={(event) => {
          event.preventDefault();
          if (!clearing) setConfirmAction(null);
        }}
        onClose={() => setConfirmAction(null)}
      >
        <h2 id="end-heading">{confirmAction === 'history' ? '清除传输记录？' : confirmAction === 'clear' ? '清除本页接收文件？' : '离开房间？'}</h2>
        <p id="end-description">{confirmAction === 'history' ? '待发送文件、全部传输记录和本页接收副本都将清除，无法撤销。已保存到设备的文件不受影响。' : confirmAction === 'clear' ? '请先确认需要的文件已保存到设备。清除后，本页将无法再次下载这些文件。' : hasReceivedFiles ? '本页接收的文件将被清除。请确认已完成所需文件的保存。' : '当前传输将被取消。对方仍可留在房间中。'}</p>
        {dialogError && <p className="dialog-error" role="alert">{dialogError}</p>}
        <div className="dialog-actions">
          <button ref={keepFilesButton} className="button button-secondary" type="button" disabled={clearing} onClick={() => setConfirmAction(null)}>
            {confirmAction === 'history' ? '保留记录' : hasReceivedFiles || confirmAction === 'clear' ? '继续保存' : '继续传输'}
          </button>
          <button
            className="button button-primary"
            type="button"
            data-testid={confirmAction === 'history' ? 'confirm-clear-history' : confirmAction === 'clear' ? 'confirm-clear-received' : 'confirm-leave-room'}
            disabled={clearing}
            onClick={() => void confirmDialogAction()}
          >
            {clearing ? '正在清除…' : confirmAction === 'history' ? '清除记录' : confirmAction === 'clear' ? '清除副本' : '离开房间'}
          </button>
        </div>
      </dialog>
    </div>
  );
}
