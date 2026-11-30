import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ActionIcon, Check, ChevronDown, ChevronRight, ClipboardPaste, FolderOpen, Lock, Scan, SquareDashed, TextSelect, Sparkles, X, Zap } from './icons';
import { presetIconFor, presetTargetLabels as targetLabels, type ShellState, type Target } from '../shared/contracts';
import { isValidShortcut, type GlobalActionId } from '../shared/shortcuts';
import { collapse } from './motion';
import { Badge, shortcutLabel, targets } from './targets';

type Permissions = { accessibility: boolean; screen: boolean };
type PermissionKey = keyof Permissions;
type TryEntry = 'select' | 'capture' | 'chat';

const SAMPLE_TEXT = '下周二的评审改到下午四点，请提前把第四季度的复盘材料发到群里，顺便确认一下新版本的发布时间。';
const skipKey = (key: PermissionKey) => `lasso.launcher.skip.${key}`;
const readSkip = (key: PermissionKey) => localStorage.getItem(skipKey(key)) === '1';

/** Records one global shortcut in place; empty stays unbound. Conflicts come back as the save error. */
function ShortcutKey({ action, label, value }: { action: GlobalActionId; label: string; value: string }) {
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  async function commit(next: string) {
    setRecording(false);
    setSaving(true);
    try {
      const res = await window.desktop.saveActionShortcut(action, next);
      setMessage(res.error || (next ? `已绑定 ${shortcutLabel(next)}` : '已清除，保持未绑定'));
    } catch (reason) {
      setMessage(String(reason));
    } finally {
      setSaving(false);
    }
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      setRecording(false);
      setMessage('');
      return;
    }
    if (event.key === 'Backspace' || event.key === 'Delete') {
      void commit('');
      return;
    }
    if (event.repeat || ['Meta', 'Alt', 'Control', 'Shift'].includes(event.key)) return;
    const modifiers = [event.metaKey && 'Command', event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift'].filter(Boolean);
    const code = event.code.replace(/^(Key|Digit|Arrow)/, '').replace(/^Backquote$/, 'Backtick').replace(/^NumpadEnter$/, 'Enter');
    const shortcut = [...modifiers, code].join('+');
    if (!isValidShortcut(shortcut)) {
      setMessage('至少要带 ⌘、⌥、⌃ 或 ⇧ 之一（F1–F24 可单独使用）');
      return;
    }
    void commit(shortcut);
  }

  return (
    <div className="l-try-key">
      <span>{label}</span>
      <button
        type="button"
        className={'l-key-rec' + (recording ? ' listen' : value ? ' set' : '')}
        disabled={saving}
        aria-label={`${label}：${value ? shortcutLabel(value) : '未绑定'}，点击录制`}
        onClick={() => {
          setRecording(!recording);
          setMessage(recording ? '' : 'Esc 取消，⌫ 清除');
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setRecording(false)}
      >
        {recording ? '按下组合键…' : <span className="mono">{value ? shortcutLabel(value) : '未绑定'}</span>}
      </button>
      {value && !recording && (
        <button type="button" className="l-icon small" disabled={saving} aria-label={'清除 ' + label} title="清除绑定" onClick={() => void commit('')}>
          <X size={13} />
        </button>
      )}
      {message && <span className="l-try-hint">{message}</span>}
    </div>
  );
}

function PermissionRow({
  name,
  granted,
  skipped,
  pending,
  text,
  onGrant,
  onSkip
}: {
  name: string;
  granted: boolean;
  skipped: boolean;
  pending: boolean;
  text: { need: string; pending: string; skipped: string; granted: string };
  onGrant: () => void;
  onSkip: () => void;
}) {
  if (granted) {
    return (
      <div className="l-perm done">
        <Check size={13} />
        <span>{text.granted}</span>
      </div>
    );
  }
  return (
    <div className="l-perm">
      <Lock size={13} />
      <span className="l-perm-text">{pending ? text.pending : skipped ? text.skipped : text.need}</span>
      <button type="button" className="l-btn small" onClick={onGrant}>
        {skipped ? `改为授权${name}` : '打开系统设置'}
      </button>
      {!skipped && (
        <button type="button" className="l-ghost small" onClick={onSkip}>
          {pending ? '先跳过' : '跳过'}
        </button>
      )}
    </div>
  );
}

/** Empty B2 launcher: try selection and capture in place, then start ChatGPT / Gemini / API or run a preset. */
export function Launcher({ state, openPermission }: { state: ShellState; openPermission: () => void }) {
  const { settings, connections } = state;
  const captureBusy = state.captureEfficiency.phase !== 'idle';
  const presets = state.presets.filter(preset => preset.enabled && !preset.needsSelection);
  const [perms, setPerms] = useState<Permissions | null>(null);
  const [skipped, setSkipped] = useState<Record<PermissionKey, boolean>>(() => ({ accessibility: readSkip('accessibility'), screen: readSkip('screen') }));
  const [asked, setAsked] = useState<Record<PermissionKey, boolean>>({ accessibility: false, screen: false });
  const [open, setOpen] = useState<TryEntry | null>('select');
  const [tryNote, setTryNote] = useState('');
  const sampleRef = useRef<HTMLParagraphElement>(null);

  const refreshPermissions = useCallback(() => {
    void window.desktop.launcherPermissions().then(setPerms, () => setPerms(null));
  }, []);
  useEffect(() => {
    refreshPermissions();
    window.addEventListener('focus', refreshPermissions);
    return () => window.removeEventListener('focus', refreshPermissions);
  }, [refreshPermissions]);

  const skip = (key: PermissionKey) => {
    localStorage.setItem(skipKey(key), '1');
    setSkipped(prev => ({ ...prev, [key]: true }));
    setAsked(prev => ({ ...prev, [key]: false }));
  };
  const grant = (key: PermissionKey) => {
    localStorage.removeItem(skipKey(key));
    setSkipped(prev => ({ ...prev, [key]: false }));
    setAsked(prev => ({ ...prev, [key]: true }));
    if (key === 'accessibility') openPermission();
    else void window.desktop.requestScreenPermission().then(ok => (ok ? refreshPermissions() : undefined));
  };

  async function trySelection(text: string) {
    setTryNote('');
    try {
      await window.desktop.trySelection(text);
    } catch (error) {
      setTryNote(error instanceof Error ? error.message : String(error));
    }
  }
  function onSampleUp() {
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? '';
    if (!text || !sampleRef.current || !selection?.anchorNode || !sampleRef.current.contains(selection.anchorNode)) return;
    void trySelection(text);
  }
  async function tryScreenshot() {
    setTryNote('');
    try {
      await window.desktop.tryScreenshot();
    } catch (error) {
      setTryNote(error instanceof Error ? error.message : String(error));
    }
  }

  const apiConn =
    connections.find(c => c.id === settings.defaultApiChat.connectionId) ||
    connections[0] ||
    null;
  const apiModel = settings.defaultApiChat.model || apiConn?.models[0] || '';
  const apiSub = apiConn ? `${apiConn.name}${apiModel ? ` · ${apiModel}` : ''}` : '轻量连续追问 · 点击配置连接';

  function targetSubtitle(target: Target) {
    if (target === 'api') return <span className="mono">{apiSub}</span>;
    return '网页 · 在小窗内使用';
  }

  const permChip = (key: PermissionKey, name: string) => {
    const granted = perms?.[key];
    const label = granted ? '已授权' : asked[key] ? '等待授权' : skipped[key] ? '已跳过' : '未授权';
    return (
      <span className={'l-perm-chip' + (granted ? ' ok' : asked[key] ? ' wait' : '')}>
        <i />
        {name} · {perms ? label : '检查中'}
      </span>
    );
  };

  const entryHead = (id: TryEntry, icon: React.ReactNode, title: string, sub: string, chip: React.ReactNode) => (
    <button
      type="button"
      className="l-card-row l-try-head"
      aria-expanded={open === id}
      onClick={() => setOpen(open === id ? null : id)}
    >
      <span className="l-preset-icon">{icon}</span>
      <span className="l-card-row-main">
        <span className="l-card-row-title">{title}</span>
        <span className="l-card-row-sub">{sub}</span>
      </span>
      {chip}
      <ChevronDown size={14} className={'l-row-chev l-try-chev' + (open === id ? ' open' : '')} />
    </button>
  );

  return (
    <>
      <div className="l-launch sk-draw">
        <div className="l-launch-intro">
          <h1 className="l-hero">
            随手<mark className="l-hero-mark">问一句</mark>，
            <br />
            再回到手上的事。
          </h1>
          <p className="l-sub">选中文字时附近会出现动作条；没有选区，就从这里开始。划词和截图都可以先在窗口里试，授权可以晚点再给。</p>
        </div>

        <section className="l-launch-sect">
          <div className="l-card-rows">
            <div className="l-try">
              {entryHead('select', <TextSelect size={16} />, '选文字', '在任意应用选中文字，旁边出现动作条', permChip('accessibility', '辅助功能'))}
              <AnimatePresence initial={false}>
                {open === 'select' && (
                  <motion.div key="select" className="l-try-body" {...collapse}>
                    <div className="l-try-inner">
                      <p ref={sampleRef} className="l-try-sample" onMouseUp={onSampleUp}>
                        {SAMPLE_TEXT}
                      </p>
                      <div className="l-try-row">
                        <span className="l-try-hint">在上面拖选几个字，弹出的就是真实动作条。这里不需要授权。</span>
                        <button type="button" className="l-ghost small" onClick={() => void trySelection(SAMPLE_TEXT)}>
                          用整段试试
                        </button>
                      </div>
                      <PermissionRow
                        name="辅助功能"
                        granted={!!perms?.accessibility}
                        skipped={skipped.accessibility}
                        pending={asked.accessibility}
                        text={{
                          need: '去别的应用划词需要「辅助功能」权限，只在你选中文字时读取所选内容。',
                          pending: '在系统设置的「辅助功能」里打开 Lasso，回到这里会自动刷新。',
                          skipped: '已跳过。上面的示例照常能用，别的应用里暂时不出现动作条。',
                          granted: '辅助功能已授权，在任何应用选中文字都会出现动作条。'
                        }}
                        onGrant={() => grant('accessibility')}
                        onSkip={() => skip('accessibility')}
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
            <div className="l-try">
              {entryHead('capture', <Scan size={16} />, '截一张图', '区域、框选、窗口，截完在原处编辑', permChip('screen', '屏幕录制'))}
              <AnimatePresence initial={false}>
                {open === 'capture' && (
                  <motion.div key="capture" className="l-try-body" {...collapse}>
                    <div className="l-try-inner">
                      <div className="l-try-row">
                        <button type="button" className="l-btn primary small" disabled={captureBusy} onClick={() => void tryScreenshot()}>
                          <Scan size={13} />
                          用本窗口试编辑器
                        </button>
                      </div>
                      <span className="l-try-hint">只取 Lasso 这个窗口的画面，不需要屏幕录制。区域截图和框选截图会读取真实屏幕。</span>
                      <div className="l-try-row">
                        <button type="button" className="l-ghost" disabled={captureBusy} onClick={() => void window.desktop.readImage()}>
                          <ClipboardPaste size={14} />
                          粘贴图片
                          <span className="l-kbd">⌘V</span>
                        </button>
                        <button type="button" className="l-ghost" disabled={captureBusy} onClick={() => void window.desktop.screenshot('area')}>
                          <Scan size={14} />
                          区域截图
                        </button>
                        <button type="button" className="l-ghost" disabled={captureBusy} onClick={() => void window.desktop.screenshot('rect')}>
                          <SquareDashed size={14} />
                          框选截图
                        </button>
                        <button type="button" className="l-ghost" disabled={captureBusy} onClick={() => void window.desktop.openLocalImage()}>
                          <FolderOpen size={14} />
                          打开图片
                        </button>
                      </div>
                      <ShortcutKey action="area" label="区域截图快捷键" value={settings.actionShortcuts.area || ''} />
                      <PermissionRow
                        name="屏幕录制"
                        granted={!!perms?.screen}
                        skipped={skipped.screen}
                        pending={asked.screen}
                        text={{
                          need: '截真实屏幕需要「屏幕录制」权限，授权后要重开一次 Lasso。',
                          pending: '在系统设置的「屏幕录制」里打开 Lasso，然后重开一次 Lasso。',
                          skipped: '已跳过。可以先用本窗口试编辑器，真正截屏时会再提醒。',
                          granted: '屏幕录制已授权，可以截真实屏幕。'
                        }}
                        onGrant={() => grant('screen')}
                        onSkip={() => skip('screen')}
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
            <div className="l-try">
              {entryHead('chat', <Sparkles size={16} />, '开始对话', '从这里打开一个新对话', null)}
              {open === 'chat' && (
                <div className="l-try-body">
                  {targets.map((target, i) => (
                    <button
                      key={target}
                      type="button"
                      className="l-card-row"
                      style={{ '--i': i } as React.CSSProperties}
                      onClick={() => void window.desktop.newTask({ target })}
                    >
                      {target === 'api' ? (
                        <span className="l-target-tile">
                          <Zap size={13} />
                        </span>
                      ) : (
                        <Badge target={target} />
                      )}
                      <span className="l-card-row-main">
                        <span className="l-card-row-title">{targetLabels[target]}</span>
                        <span className="l-card-row-sub">{targetSubtitle(target)}</span>
                      </span>
                      {target === settings.lastTarget && <span className="l-chip">上次使用</span>}
                      <ChevronRight size={14} className="l-row-chev" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          {tryNote && (
            <p className="l-try-error" role="alert">
              {tryNote}
            </p>
          )}
        </section>


        {presets.length > 0 && (
          <section className="l-launch-sect">
            <h2 className="l-label">常用预设 · 无需选区</h2>
            <div className="l-card-rows l-stagger">
              {presets.slice(0, 6).map((preset, i) => (
                <button
                  key={preset.id}
                  type="button"
                  className="l-card-row compact"
                  style={{ '--i': i + targets.length } as React.CSSProperties}
                  onClick={() => void window.desktop.runPreset(preset.id)}
                >
                  <span className="l-preset-icon"><ActionIcon id={presetIconFor(settings.actionBar, preset)} size={16} /></span>
                  <span className="l-card-row-title grow">{preset.name}</span>
                  <span className="l-card-row-sub">
                    {targetLabels[preset.target]} · {preset.kind === 'image' ? '生图' : preset.mode === 'edit' ? '先编辑' : '直接发送'}
                  </span>
                  <ChevronRight size={14} className="l-row-chev" />
                </button>
              ))}
            </div>
          </section>
        )}

        <ShortcutKey action="open-launcher" label="打开 Lasso 的快捷键" value={settings.actionShortcuts['open-launcher'] || ''} />
      </div>

    </>
  );
}
