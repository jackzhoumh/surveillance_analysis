import {useEffect, useRef, useState} from 'react';
import {Button, Input, Modal, Radio} from 'antd';
import {scope} from '../../base/assets';
import {useI18n} from '../common/i18n';
import {logs} from '../../components/logging/store';

export function PasswordSettings({visible}: {visible: boolean}) {
  const {t} = useI18n();
  const manager = scope.__deskProtection;
  const [open, setOpen] = useState(false),
    [prior, setPrior] = useState(''),
    [next, setNext] = useState(''),
    [confirm, setConfirm] = useState(''),
    [remove, setRemove] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState(''),
    [digest, setDigest] = useState('');
  const operation = useRef<AbortController | null>(null);
  const close = () => {
    operation.current?.abort();
    setOpen(false);
    setPrior('');
    setNext('');
    setConfirm('');
    setRemove(false);
    setMessage('');
    setError('');
    setDigest('');
  };
  useEffect(() => {
    if (!visible) close();
  }, [visible]);
  useEffect(() => () => operation.current?.abort(), []);
  if (!manager) return null;
  const choose = (window as any).showOpenFilePicker;
  async function save(overwrite: boolean) {
    if (busy) return;
    setError('');
    setMessage('');
    setDigest('');
    if (manager.locked && !prior) {
      setError(t.errNeedCurrentPwd);
      return;
    }
    if (!remove && (!next || next !== confirm)) {
      setError(next ? t.errMismatchPwd : t.errNeedNewPwd);
      return;
    }
    const abort = new AbortController();
    operation.current = abort;
    setBusy(true);
    const opKind = remove ? 'remove' : manager.locked ? 'change' : 'set';
    const saveMode = overwrite ? 'overwrite' : 'save_new';
    const span = logs().startSpan({
      level: 'action',
      category: 'ui',
      event: 'security.password.save',
      messageZh: `执行启动密码操作（${opKind} / ${saveMode}）`,
      messageEn: `Startup password operation (${opKind} / ${saveMode})`,
      meta: {opKind, saveMode},
    });
    try {
      let handle;
      if (overwrite) {
        [handle] = await choose.call(window, {
          multiple: false,
          types: [{description: 'HTML', accept: {'text/html': ['.html', '.htm']}}],
        });
        if (
          handle.requestPermission &&
          (await handle.requestPermission({mode: 'readwrite'})) !== 'granted'
        )
          throw Error(t.errNoWritePerm);
      }
      abort.signal.throwIfAborted();
      const result = await manager.save(
        prior,
        remove ? '' : next,
        handle,
        abort.signal,
        setMessage,
      );
      if (abort.signal.aborted) return;
      if (!handle) {
        const url = URL.createObjectURL(result.blob),
          link = document.createElement('a');
        link.href = url;
        link.download = 'surveillance_analysis.html';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      setPrior('');
      setNext('');
      setConfirm('');
      setRemove(false);
      setDigest(result.sha512);
      setMessage(handle ? t.msgOverwritten : t.msgSavedNew);
      span.end({
        level: 'state',
        messageZh: `启动密码操作完成（${opKind} / ${handle ? '授权覆盖' : '另存副本'}）`,
        messageEn: `Startup password operation completed (${opKind} / ${handle ? 'overwrite' : 'save_new'})`,
        meta: {opKind, saveMode, status: 'ok'},
      });
    } catch (e) {
      if (!abort.signal.aborted) {
        const cancelled = (e as Error).name === 'AbortError';
        setMessage('');
        setError(cancelled ? t.msgSaveCancelled : (e as Error).message);
        span.end({
          level: cancelled ? 'state' : 'error',
          messageZh: cancelled
            ? `启动密码操作已取消（${opKind}）`
            : `启动密码操作失败（${opKind}）：${(e as Error).message}`,
          messageEn: cancelled
            ? `Startup password operation cancelled (${opKind})`
            : `Startup password operation failed (${opKind}): ${(e as Error).message}`,
          meta: {opKind, saveMode, status: cancelled ? 'cancelled' : 'error'},
        });
      }
    } finally {
      if (operation.current === abort) {
        operation.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <>
      <Button
        data-hint="password"
        data-tip={t.tips.passwordSettings}
        onClick={() => {
          setOpen(true);
          logs().record({
            level: 'action',
            category: 'ui',
            event: 'security.password.open',
            messageZh: '打开启动密码设置窗口',
            messageEn: 'Opened startup password dialog',
          });
        }}
      >
        {t.passwordTitle}
      </Button>
      <Modal
        title={t.passwordTitle}
        open={open && visible}
        onCancel={close}
        footer={null}
        maskClosable={!busy}
        destroyOnHidden
      >
        <div className="password-form">
          <p className="muted">{manager.locked ? t.passwordLockedDesc : t.passwordOpenDesc}</p>
          {manager.locked && (
            <>
              <label>
                {t.currentPassword}
                <Input.Password
                  aria-label={t.currentPassword}
                  autoComplete="current-password"
                  disabled={busy}
                  value={prior}
                  onChange={(e) => setPrior(e.target.value)}
                />
              </label>
              <Radio.Group
                aria-label={t.passwordActionAria}
                disabled={busy}
                value={remove}
                onChange={(e) => setRemove(e.target.value)}
                options={[
                  {label: t.passwordChange, value: false},
                  {label: t.passwordRemove, value: true},
                ]}
              />
            </>
          )}
          {!remove && (
            <>
              <label>
                {t.newPassword}
                <Input.Password
                  aria-label={t.newPassword}
                  autoComplete="new-password"
                  disabled={busy}
                  value={next}
                  onChange={(e) => setNext(e.target.value)}
                />
              </label>
              <label>
                {t.confirmPassword}
                <Input.Password
                  aria-label={t.confirmPassword}
                  autoComplete="new-password"
                  disabled={busy}
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
              </label>
            </>
          )}
          {remove && <p className="muted">{t.passwordRemoveNote}</p>}
          <div className="password-actions">
            <Button type="primary" disabled={busy} onClick={() => save(false)}>
              {t.saveNewHtml}
            </Button>
            {choose && (
              <Button disabled={busy} onClick={() => save(true)}>
                {t.overwriteHtml}
              </Button>
            )}
            <Button onClick={close}>{busy ? t.cancelSave : t.closeBtn}</Button>
          </div>
          {message && (
            <p role="status" className="feedback">
              {message}
            </p>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          {digest && (
            <label>
              {t.newFileSha512}
              <Input.TextArea
                aria-label={t.newFileSha512}
                readOnly
                value={digest}
                autoSize
                onFocus={(e) => e.target.select()}
              />
            </label>
          )}
        </div>
      </Modal>
    </>
  );
}
