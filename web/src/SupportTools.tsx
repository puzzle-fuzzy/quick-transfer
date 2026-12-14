import { useEffect, useRef, useState } from 'react';
import type { TransferView } from './lib/engine';
import { buildDiagnostics } from './lib/diagnostics';
import { buildInfo } from './build-info';

export function SupportTools({ view }: { view: TransferView }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const [report, setReport] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [copying, setCopying] = useState(false);
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current++; }, []);
  useEffect(() => {
    if (report !== null && dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      copyButton.current?.focus();
    }
  }, [report]);
  function close() {
    attempt.current++;
    dialog.current?.close();
    setReport(null); setFeedback(''); setCopying(false);
  }
  async function copy() {
    if (report === null || copying) return;
    const current = ++attempt.current;
    setCopying(true); setFeedback('');
    try {
      await navigator.clipboard.writeText(report);
      if (current === attempt.current) setFeedback('已复制。');
    } catch {
      if (current === attempt.current) setFeedback('无法访问剪贴板，请选中文本后手动复制。');
    } finally { if (current === attempt.current) setCopying(false); }
  }
  return <>
    <button className="footer-button" type="button" data-testid="open-diagnostics" onClick={() => { setFeedback(''); setReport(buildDiagnostics(view, buildInfo)); }}>排障信息</button>
    <dialog ref={dialog} className="end-dialog diagnostics-dialog" aria-labelledby="diagnostics-heading" aria-describedby="diagnostics-description" onCancel={event => { event.preventDefault(); close(); }} onClose={() => { if (dialog.current?.open) return; attempt.current++; setReport(null); setFeedback(''); setCopying(false); }}>
      <h2 id="diagnostics-heading">排障信息</h2>
      <p id="diagnostics-description">仅在本页生成，不自动上传；不含房间码、文件名、内容或凭据。</p>
      <label className="visually-hidden" htmlFor="diagnostics-report">可复制的排障信息</label>
      <textarea id="diagnostics-report" data-testid="diagnostics-report" value={report ?? ''} readOnly spellCheck={false} onFocus={event => event.currentTarget.select()} />
      <p className="diagnostics-feedback" role="status">{feedback}</p>
      <div className="dialog-actions">
        <button className="button button-secondary" type="button" onClick={close}>关闭</button>
        <button ref={copyButton} className="button button-primary" data-testid="copy-diagnostics" type="button" disabled={copying} onClick={() => void copy()}>{copying ? '正在复制…' : '复制排障信息'}</button>
      </div>
    </dialog>
  </>;
}
