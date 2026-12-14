import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { File, Monitor, FolderOpen, RefreshCw, X, ArrowRight, LoaderCircle } from 'lucide-react';
import './styles.css';

interface SourceFile { id: string; name: string; size: number }
interface Device { fingerprint: string; alias: string; address: string }
interface Offer { id: string; peer: Device; files: SourceFile[] }
interface Transfer { id: string; transferId: string; name: string; peer: string; direction: 'send' | 'receive'; status: string; bytes: number; total: number; saved: boolean; error?: string }
interface Snapshot { ready: boolean; discoveryError: string | null; alias: string; devices: Device[]; files: SourceFile[]; offers: Offer[]; transfers: Transfer[]; busy: boolean; error: string | null }
interface UpdateState { phase: string; version?: string; notes?: string; downloaded: number; total?: number; error?: string }
const empty: Snapshot = { ready: false, discoveryError: null, alias: '', devices: [], files: [], offers: [], transfers: [], busy: false, error: null };
const sizes = (n: number) => n < 1000 ? `${n} B` : n < 1_000_000 ? `${(n / 1000).toFixed(1)} KB` : `${(n / 1_000_000).toFixed(1)} MB`;
const labels: Record<string, string> = { preparing: '准备中', pending: '等待接收', waiting: '等待接收', sending: '发送中', receiving: '接收中', received: '已完成', failed: '失败', cancelled: '已取消', skipped: '未选择', rejected: '已拒收' };

function App() {
  const [snapshot, setSnapshot] = useState(empty);
  const [tab, setTab] = useState<'send' | 'receive' | 'history'>('send');
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [error, setError] = useState('');
  const [updates, setUpdates] = useState<UpdateState>({ phase: 'idle', downloaded: 0 });
  const [version, setVersion] = useState('');
  const [platform, setPlatform] = useState('');
  const refreshVersion = useRef(0);
  const refresh = async () => { const version = ++refreshVersion.current; const value = await invoke<Snapshot>('desktop_snapshot'); if (version === refreshVersion.current) setSnapshot(value); };
  async function action(command: string, args?: Record<string, unknown>) {
    try { setError(''); await invoke(command, args); await refresh(); return true; }
    catch (failure) { setError(typeof failure === 'string' ? failure : '操作未完成，请重试。'); return false; }
  }
  useEffect(() => {
    let mounted = true;
    const subscriptions = [
      listen('desktop-changed', () => { if (mounted) void refresh(); }),
      listen('show-send', () => setTab('send')),
      listen('incoming-offer', () => setTab('receive')),
      listen<UpdateState>('desktop-update', event => setUpdates(event.payload)),
    ];
    void refresh().catch(() => setError('无法启动桌面服务，请退出后重试。'));
    void invoke<string>('desktop_version').then(setVersion);
    void invoke<string>('desktop_platform').then(setPlatform);
    void invoke<UpdateState>('desktop_update_state').then(setUpdates);
    return () => { mounted = false; for (const pending of subscriptions) void pending.then(unlisten => unlisten()); };
  }, []);
  useEffect(() => {
    setSelected(previous => Object.fromEntries(snapshot.offers.map(offer => [offer.id, previous[offer.id] ?? offer.files.map(file => file.id)])));
  }, [snapshot.offers.map(offer => offer.id).join('|')]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') { event.preventDefault(); setTab('send'); void action('choose_files'); }
    };
    addEventListener('keydown', onKey); return () => removeEventListener('keydown', onKey);
  }, []);
  const displayError = error || snapshot.error;
  return <div className="desktop-shell">
    <header className="toolbar">
      <nav aria-label="文件传输">
        {([['send', '发送'], ['receive', '接收'], ['history', '传输记录']] as const).map(([value, label]) => <button type="button" aria-current={tab === value ? 'page' : undefined} key={value} onClick={() => setTab(value)}>{label}{value === 'receive' && snapshot.offers.length > 0 ? ` (${snapshot.offers.length})` : ''}</button>)}
      </nav>
      <button type="button" className="quiet" disabled={!snapshot.ready} onClick={() => void action('open_receive_folder')} aria-label="打开接收文件夹"><FolderOpen size={18} />接收文件夹</button>
    </header>
    {displayError && <div className="error-banner" role="alert"><span>{displayError}</span>{!snapshot.ready && snapshot.error && <button type="button" onClick={() => void action('retry_local_network')}>重试</button>}<button className="icon" aria-label="关闭提示" onClick={() => { setError(''); void action('clear_desktop_error'); }}><X size={16}/></button></div>}
    {updates.phase === 'available' && updates.notes && <div className="update-notes"><strong>{updates.version}</strong><span>{updates.notes}</span></div>}
    <main>
      {tab === 'send' && <div className="send-layout">
        <section className="sources" aria-label="待发送文件">
          <div className="section-toolbar"><h2>{snapshot.files.length ? `${snapshot.files.length} 个文件` : '文件'}</h2>{snapshot.files.length > 0 && <button type="button" className="quiet" disabled={snapshot.busy} onClick={() => void action('choose_files')}>添加文件</button>}</div>
          {snapshot.files.length === 0 ? <div className="empty-files"><button type="button" className="primary" disabled={snapshot.busy} onClick={() => void action('choose_files')}>选择文件</button><p>单文件最多 300 MB，每次最多 32 个</p></div> : <ul className="file-list">{snapshot.files.map(file => <li key={file.id}><File size={18}/><div className="file-content"><span className="file-name" title={file.name}>{file.name}</span><span className="muted">{sizes(file.size)}</span></div><button type="button" className="icon" aria-label={`移除 ${file.name}`} disabled={snapshot.busy} onClick={() => void action('remove_source', { id: file.id })}><X size={16}/></button></li>)}</ul>}
        </section>
        <section className="devices" aria-labelledby="devices-title">
          <div className="section-toolbar"><h2 id="devices-title">附近设备</h2>{!snapshot.ready && <LoaderCircle size={16} className="spinner" aria-label="正在启动"/>}</div>
          {snapshot.discoveryError && <div className="discovery-error" role="alert"><p>{snapshot.discoveryError}</p>{platform === 'macos' && <button type="button" onClick={() => void action('open_local_network_settings')}>系统权限设置</button>}</div>}
          {snapshot.devices.length === 0 ? (snapshot.discoveryError ? null : <div className="empty-state"><p>{snapshot.ready ? '附近暂无设备。请确认另一台电脑已打开快传，并允许本地网络访问。' : '正在查找附近设备…'}</p></div>) : <ul className="device-list">{snapshot.devices.map(device => <li key={device.fingerprint}><button type="button" disabled={snapshot.busy || snapshot.files.length === 0} onClick={() => void action('send_to_device', { fingerprint: device.fingerprint }).then(ok => { if (ok) setTab('history'); })} aria-label={`发送到 ${device.alias}`} title={snapshot.files.length === 0 ? '请先选择文件' : undefined}><Monitor size={22}/><span className="device-name">{device.alias}</span><ArrowRight size={18}/></button></li>)}</ul>}
          {snapshot.busy && <p className="sending-state" role="status"><LoaderCircle size={15} className="spinner"/>正在发送</p>}
        </section>
      </div>}
      {tab === 'receive' && <section className="receive-layout" aria-label="接收请求">
        {snapshot.offers.length === 0 ? <div className="empty-state"><Monitor size={26}/><p>等待其他设备发送文件</p></div> : snapshot.offers.map(offer => <article className="offer" key={offer.id}>
          <h2>{offer.peer.alias}</h2>
          <ul className="offer-files">{offer.files.map(file => <li key={file.id}><label><input type="checkbox" checked={(selected[offer.id] ?? []).includes(file.id)} onChange={event => setSelected(previous => ({ ...previous, [offer.id]: event.target.checked ? [...(previous[offer.id] ?? []), file.id] : (previous[offer.id] ?? []).filter(id => id !== file.id) }))}/><span className="file-name">{file.name}</span><span className="muted">{sizes(file.size)}</span></label></li>)}</ul>
          <div className="offer-actions"><button type="button" className="quiet" onClick={() => void action('answer_offer', { id: offer.id, files: [] })}>拒收</button><button type="button" className="primary" disabled={!(selected[offer.id]?.length)} onClick={() => { void action('answer_offer', { id: offer.id, files: selected[offer.id] ?? [] }).then(ok => { if (ok) setTab('history'); }); }}>接收 {selected[offer.id]?.length ?? 0} 个文件</button></div>
        </article>)}
      </section>}
      {tab === 'history' && <section className="history-layout" aria-label="传输记录">
        {snapshot.files.length > 0 && !snapshot.busy && <div className="history-actions"><button type="button" className="quiet" onClick={() => setTab('send')}>继续发送 {snapshot.files.length} 个文件</button></div>}
        {snapshot.transfers.length === 0 ? <div className="empty-state"><File size={26}/><p>暂无传输记录</p></div> : <ul className="transfer-list">{snapshot.transfers.map(file => <li key={file.id}><File size={19}/><div className="file-content"><span className="file-name">{file.name}</span><div className="file-meta"><span>{file.direction === 'send' ? '发往' : '来自'} {file.peer}</span><span>{file.saved ? '已保存' : labels[file.status] ?? file.status}</span></div>{['sending', 'receiving'].includes(file.status) && <><progress value={file.bytes} max={file.total || 1} aria-label={`${file.name}传输进度`}/><span className="muted">{sizes(file.bytes)} / {sizes(file.total)}</span></>}{file.error && <p className="file-error">{file.error}</p>}</div>{['waiting', 'preparing', 'pending', 'sending', 'receiving'].includes(file.status) ? <button type="button" className="quiet" onClick={() => void action('cancel_transfer', { id: file.transferId })}>取消</button> : file.saved ? <button type="button" className="quiet" onClick={() => void action('show_received_file', { id: file.id })}>在文件夹中显示</button> : null}</li>)}</ul>}
      </section>}
    </main>
    <footer className="statusbar"><span>{snapshot.alias || '正在启动…'}</span><div className="update-status" role="status">
      {updates.error && <span>{updates.error}</span>}
      {updates.phase === 'available' ? <button type="button" onClick={() => void action('install_desktop_update')}>更新到 {updates.version} 并重启</button> : ['checking', 'downloading', 'installing'].includes(updates.phase) ? <span>{updates.phase === 'checking' ? '正在检查更新…' : updates.phase === 'installing' ? '正在安装…' : `下载更新 ${updates.total ? Math.round(updates.downloaded / updates.total * 100) + '%' : sizes(updates.downloaded)}`}</span> : <button type="button" onClick={() => void action('check_desktop_update')}><RefreshCw size={12}/>{updates.phase === 'current' ? '已是最新版本' : `检查更新${version ? ` · ${version}` : ''}`}</button>}
    </div></footer>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App/>);
