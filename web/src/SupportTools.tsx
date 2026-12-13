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
      if (current === attempt.current) setFeedback('已复制，可粘贴给协助排查的人。');
    } catch {
      if (current === attempt.current) setFeedback('无法访问剪贴板，请在下方选择并手动复制。');
    } finally { if (current === attempt.current) setCopying(false); }
  }
  return <>
    <button className="footer-button" type="button" data-testid="open-diagnostics" onClick={() => { setFeedback(''); setReport(buildDiagnostics(view, buildInfo)); }}>排障信息</button>
    <dialog ref={dialog} className="end-dialog diagnostics-dialog" aria-labelledby="diagnostics-heading" aria-describedby="diagnostics-description" onCancel={event => { event.preventDefault(); close(); }} onClose={() => { if (dialog.current?.open) return; attempt.current++; setReport(null); setFeedback(''); setCopying(false); }}>
      <h2 id="diagnostics-heading">排障信息</h2>
      <p id="diagnostics-description">以下信息仅在本页生成，不会自动上传。包含版本、系统类别、连接状态和结果数量，不含房间码、文件名、文件内容或身份凭据。</p>
      <label className="visually-hidden" htmlFor="diagnostics-report">可复制的排障信息</label>
      <textarea id="diagnostics-report" data-testid="diagnostics-report" value={report ?? ''} readOnly spellCheck={false} onFocus={event => event.currentTarget.select()} />
      {feedback && <p className="dialog-error" role="status">{feedback}</p>}
      <div className="dialog-actions">
        <button className="button button-secondary" type="button" onClick={close}>关闭</button>
        <button ref={copyButton} className="button button-primary" data-testid="copy-diagnostics" type="button" disabled={copying} onClick={() => void copy()}>{copying ? '正在复制…' : '复制排障信息'}</button>
      </div>
    </dialog>
  </>;
}
