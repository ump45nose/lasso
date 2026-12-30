import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { AnimatePresence, motion, useAnimationControls } from 'motion/react';
import {
  ActionIcon,
  ArrowUpRight,
  Check,
  CircleAlert,
  Copy,
  CornerDownLeft,
  Ellipsis,
  NotebookPen,
  Pin,
  RotateCcw,
  SlidersHorizontal,
  X
} from './icons';
import {
  BAR_MENU,
  presetTargetLabels as targetLabels,
  type ActionBarAPI,
  type ActionBarItem,
  type ActionBarLayout,
  type ActionBarState,
  type FastApiCardState,
  type WritebackStatus
} from '../shared/contracts';
import { BrandMark } from './BrandMark';
import { useAppearance } from './fonts';
import { Glide, pop, replaySketchDraw, spring } from './motion';
import { Badge } from './targets';

declare global {
  interface Window {
    actionBar: ActionBarAPI;
  }
}

type Spot = { id: string; x: number; width: number };
const TIP_DELAY = 350;

function renderInlineCode(line: string) {
  const parts = line.split(/(`[^`]+`)/g);
  return parts.map((part, i) =>
    part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
      <code key={i} className="ab-inline-code mono">
        {part.slice(1, -1)}
      </code>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    )
  );
}

const WRITEBACK_TITLE: Record<WritebackStatus, string> = {
  writing: '正在写回原选区',
  verified: '已写回原选区',
  retry: '没有写回原选区',
  stale: '原选区已变，没有写入',
  unsupported: '这里不支持安全写回',
  unconfirmed: '已尝试写入，但没能核实'
};
const WRITEBACK_BUTTON: Record<WritebackStatus, string> = {
  writing: '写入中…',
  verified: '已写回并核实',
  retry: '重试写回',
  stale: '需重新划词',
  unsupported: '无法写回此处',
  unconfirmed: '已阻止重复写回'
};

function FastApiCard({ card, side }: { card: FastApiCardState; side: 'above' | 'below' }) {
  const box = useRef<HTMLDivElement>(null);
  const writeback = card.writeback;
  const status = writeback?.status;
  /** Once a write-back has been tried the answer becomes an editable draft; replace/copy/note all use the draft. */
  const [draft, setDraft] = useState(card.text);
  const [closeArmed, setCloseArmed] = useState(false);
  useEffect(() => {
    if (!writeback) setDraft(card.text);
  }, [card.text, writeback]);
  useEffect(() => setCloseArmed(false), [status]);
  const editable = !!status && status !== 'writing' && status !== 'verified';
  const canReplace = card.status !== 'streaming' && !!draft.trim() && (!status || status === 'retry');
  const copyFirst = status === 'stale' || status === 'unsupported' || status === 'unconfirmed';
  /** Closing loses the answer; ask once when it never reached the original text. */
  const needsCloseConfirm = !!status && status !== 'verified' && status !== 'writing';

  useEffect(() => {
    if (!box.current) return;
    const report = () => {
      if (box.current) window.actionBar.cardHeight(box.current.offsetHeight);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(box.current);
    return () => {
      observer.disconnect();
      window.actionBar.cardHeight(0);
    };
  }, [card.status, card.text, card.error, status]);

  const close = () => {
    if (needsCloseConfirm && !closeArmed) {
      setCloseArmed(true);
      return;
    }
    window.actionBar.closeFastCard();
  };
  const replace = () => {
    if (canReplace) void window.actionBar.replaceSelection(draft);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && canReplace) {
        event.preventDefault();
        replace();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && draft.trim()) {
        const field = event.target instanceof HTMLTextAreaElement ? event.target : null;
        if (field ? field.selectionStart !== field.selectionEnd : !!window.getSelection()?.toString()) return;
        event.preventDefault();
        void window.actionBar.copyFastResult(draft);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const dotClass = card.status === 'streaming' || status === 'writing' ? 'running' : card.status === 'error' || (status && status !== 'verified') ? 'error' : 'complete';
  const paragraphs = (card.text || '').split(/\n{2,}/);

  return (
    <motion.div
      ref={box}
      className={'ab-fast-card ' + side}
      role="dialog"
      aria-label={`${card.presetName} 速查结果`}
      style={{ [side === 'above' ? 'bottom' : 'top']: 36 + 40 + BAR_MENU.gap }}
      initial={{ opacity: 0, y: side === 'above' ? 8 : -8, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.1 } }}
      transition={spring}
      onPointerEnter={() => window.actionBar.hit(true)}
    >
      <div className="ab-fast-head">
        <span className={'dot ' + dotClass} />
        <strong className="ab-fast-title">{card.presetName}</strong>
        <span className="ab-fast-meta mono">
          {card.model || 'API'}
          {card.firstTokenMs ? ` · 首字 ${card.firstTokenMs}ms` : ''}
        </span>
        <AnimatePresence mode="wait" initial={false}>
          {closeArmed ? (
            <motion.button key="armed" type="button" className="ab-fast-btn danger-solid push" aria-label="确认关闭快答卡" {...pop} onClick={close}>
              <X size={12} />
              {status === 'unconfirmed' ? '写回未确认，再点关闭' : '回答还没写回，再点关闭'}
            </motion.button>
          ) : (
            <motion.button key="x" type="button" className="ab-fast-icon push" aria-label="关闭快答卡" {...pop} onClick={close}>
              <X size={14} />
            </motion.button>
          )}
        </AnimatePresence>
      </div>
      {writeback && (
        <div className={'ab-wb ' + status} role={status === 'writing' || status === 'verified' ? 'status' : 'alert'}>
          {status === 'verified' ? <Check size={14} /> : status === 'writing' ? <span className="dot running" /> : <CircleAlert size={14} />}
          <div className="ab-wb-text">
            {status !== 'writing' && status !== 'verified' && <strong>{WRITEBACK_TITLE[status!]}</strong>}
            <span>{writeback.message}</span>
          </div>
        </div>
      )}
      <div className={'ab-fast-body' + (editable ? ' editing' : '')}>
        {card.status === 'error' ? (
          <div className="ab-fast-error" role="alert">
            <span>{card.error || '请求失败'}</span>
            <button type="button" className="ab-fast-btn" onClick={() => void window.actionBar.retryFastCard()}>
              <RotateCcw size={12} />
              重试
            </button>
          </div>
        ) : editable ? (
          <textarea
            className="ab-fast-draft"
            aria-label="快答结果，可编辑"
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onFocus={() => window.actionBar.hit(true)}
          />
        ) : (
          <div className="ab-fast-prose">
            {(card.text ? paragraphs : ['正在连接模型…']).map((para, idx) => (
              <p key={idx}>
                {renderInlineCode(para)}
                {card.status === 'streaming' && idx === paragraphs.length - 1 && <span className="l-caret" />}
              </p>
            ))}
          </div>
        )}
      </div>
      <div className="ab-fast-foot">
        <button type="button" className={'ab-fast-btn' + (copyFirst ? '' : ' primary')} disabled={!canReplace} onClick={replace}>
          <CornerDownLeft size={13} />
          {status ? WRITEBACK_BUTTON[status] : '替换选中文本'}
        </button>
        <button type="button" className={'ab-fast-btn' + (copyFirst ? ' primary' : ' ghost')} disabled={!draft.trim()} onClick={() => void window.actionBar.copyFastResult(draft)}>
          <Copy size={13} />
          复制<kbd>⌘C</kbd>
        </button>
        <button type="button" className="ab-fast-icon" aria-label="存入便签" title="存入便签" disabled={!draft.trim()} onClick={() => void window.actionBar.noteFastResult(draft)}>
          <NotebookPen size={14} />
        </button>
        <button
          type="button"
          className="ab-fast-icon"
          aria-label="钉为贴图"
          title="钉为贴图"
          disabled={!draft.trim() || card.status === 'streaming'}
          onClick={() => void window.actionBar.pinFastResult(draft)}
        >
          <Pin size={14} />
        </button>
        {!writeback && (
          <button type="button" className="ab-fast-icon" aria-label="重新生成" title="重新生成" onClick={() => void window.actionBar.retryFastCard()}>
            <RotateCcw size={14} />
          </button>
        )}
        <button type="button" className="ab-fast-link push" onClick={() => void window.actionBar.continueFastInChat(draft)}>
          继续追问
          <ArrowUpRight size={13} />
        </button>
      </div>
      {writeback && status !== 'verified' && <div className="ab-fast-note">写回直接改原选区并读回核对，不经过剪贴板</div>}
    </motion.div>
  );
}

export function ActionBar() {
  const copyOnly = new URLSearchParams(window.location.search).get('copyOnly') === '1';
  const [state, setState] = useState<ActionBarState | null>(null);
  const [layout, setLayout] = useState<ActionBarLayout>({ tip: 'above', menu: 'above' });
  const tipSide = layout.tip;
  const [entry, setEntry] = useState(0);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [tip, setTip] = useState<Spot | null>(null);
  const [pressed, setPressed] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [row, setRow] = useState<string | null>(null);
  const [sending, setSending] = useState<{ target: string; width: number } | null>(null);
  useAppearance(state?.fonts);
  const capsule = useRef<HTMLDivElement>(null);
  const tipTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastSpot = useRef<Spot | null>(null);
  const tipBox = useRef<HTMLDivElement>(null);
  const [tipWidth, setTipWidth] = useState(0);
  const controls = useAnimationControls();

  // The window is reused between selections; restart the icon draw-in each time it is shown.
  useLayoutEffect(() => {
    replaySketchDraw(capsule.current);
  }, [entry]);

  useEffect(() => {
    document.documentElement.classList.add('ab-html');
    document.body.classList.add('ab-body');
    const stops = [
      window.actionBar.onState(setState),
      window.actionBar.onEnter(next => {
        setLayout(next);
        setEntry(n => n + 1);
        setSpot(null);
        setTip(null);
        setPressed(null);
        setMenu(false);
        void controls.start({ opacity: [0, 1], y: [next.tip === 'above' ? 4 : -4, 0], scale: [0.96, 1], transition: spring });
      })
    ];
    if (!copyOnly) void window.actionBar.getState().then(setState);
    const observer = new ResizeObserver(() => {
      if (capsule.current) window.actionBar.resize(capsule.current.offsetWidth);
    });
    if (capsule.current) observer.observe(capsule.current);
    return () => {
      stops.forEach(stop => stop());
      observer.disconnect();
      clearTimeout(tipTimer.current);
    };
  }, []);

  function enter(id: string, event: React.PointerEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    const next = { id, x: button.offsetLeft, width: button.offsetWidth };
    lastSpot.current = spot;
    setSpot(next);
    clearTimeout(tipTimer.current);
    if (copyOnly) return;
    if (tip) setTip(next);
    else tipTimer.current = setTimeout(() => setTip(next), TIP_DELAY);
  }

  function leave() {
    if (menu || state?.fastCard) return;
    lastSpot.current = null;
    setSpot(null);
    clearTimeout(tipTimer.current);
    setTip(null);
    window.actionBar.hit(false);
  }

  function triggerItem(item: ActionBarItem, button?: HTMLButtonElement) {
    const width = capsule.current?.offsetWidth || 320;
    if (button && spot?.id !== item.id) {
      lastSpot.current = null;
      setSpot({ id: item.id, x: button.offsetLeft, width: button.offsetWidth });
    }
    clearTimeout(tipTimer.current);
    setTip(null);
    setPressed(item.id);

    if (item.kind === 'translate' || item.kind === 'note' || item.target === 'api') {
      setTimeout(() => {
        setPressed(null);
        if (!button) setMenu(false);
      }, 120);
      if (item.kind === 'preset' && state?.fastCard?.presetId === item.id) {
        void window.actionBar.retryFastCard();
      } else {
        void window.actionBar.runItem(item.id);
      }
      return;
    }

    const label = item.target ? targetLabels[item.target] : 'AI';
    setTimeout(() => {
      setPressed(null);
      setSending({ target: label, width });
      if (!button) setMenu(false);
    }, 120);
    void window.actionBar.runItem(item.id).finally(() => setTimeout(() => setSending(null), 400));
  }

  function toggleMenu(open: boolean) {
    setMenu(open);
    clearTimeout(tipTimer.current);
    setTip(null);
    if (!open) setSpot(null);
    window.actionBar.menu(open);
  }

  useLayoutEffect(() => {
    if (tipBox.current) setTipWidth(tipBox.current.offsetWidth);
  }, [tip?.id]);

  const items = state?.items || [];
  const more = state?.more || [];
  const fastCard = state?.fastCard || null;
  const display = state?.display || 'both';
  const tipItem = tip ? items.find(i => i.id === tip.id) : undefined;
  const slide = Boolean(lastSpot.current);
  const tipX = tip ? Math.min(Math.max(tip.x + tip.width / 2, tipWidth / 2 - 12), (capsule.current?.offsetWidth || 0) + 12 - tipWidth / 2) : 0;

  return (
    <div
      className={'ab-stage menu-' + layout.menu}
      onPointerDown={event => {
        if (event.target === event.currentTarget) {
          if (menu) toggleMenu(false);
          if (fastCard) window.actionBar.closeFastCard();
          window.actionBar.hit(false);
        }
      }}
    >
      <motion.div
        ref={capsule}
        className="ab-bar sk-draw"
        animate={controls}
        style={sending ? { minWidth: sending.width } : undefined}
        role={sending ? 'status' : 'toolbar'}
        aria-label="Lasso 动作条"
        onPointerEnter={() => window.actionBar.hit(true)}
        onPointerLeave={leave}
      >
        <span className="ab-mark">
          <BrandMark key={entry + (sending ? '-send' : '')} size={18} ink="var(--on-ink)" draw={sending ? 'loop' : 'once'} />
        </span>
        <AnimatePresence mode="popLayout" initial={false}>
          {sending ? (
            <motion.span key="sending" className="ab-sending" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
              正在交给 {sending.target}…
            </motion.span>
          ) : (
            <motion.span key="buttons" className="ab-buttons" exit={{ opacity: 0, y: -4, transition: { duration: 0.1 } }}>
              {spot && (
                <motion.span
                  className={'ab-pill' + (pressed ? ' pressed' : '')}
                  aria-hidden="true"
                  initial={false}
                  animate={{ x: spot.x, width: spot.width }}
                  transition={slide ? spring : { duration: 0 }}
                />
              )}
              {items.map((item, idx) => (
                <Fragment key={`${item.kind}:${item.id}`}>
                  {item.kind === 'note' && idx > 0 && <span className="ab-sep" />}
                  <button
                    type="button"
                    className={[
                      'sk-wiggle',
                      display === 'icon' ? 'icon-only' : '',
                      spot?.id === item.id ? 'on' : item.kind === 'preset' && fastCard?.presetId === item.id ? 'act' : ''
                    ].filter(Boolean).join(' ')}
                    style={{ '--sk-delay': `${90 + idx * 45}ms` } as CSSProperties}
                    disabled={Boolean(state?.busy || pressed)}
                    aria-label={item.name}
                    onPointerEnter={event => enter(item.id, event)}
                    onClick={event => triggerItem(item, event.currentTarget)}
                  >
                    {display !== 'text' && <ActionIcon id={item.icon} size={display === 'icon' ? 18 : 17} />}
                    {display !== 'icon' && item.name}
                  </button>
                </Fragment>
              ))}
              {copyOnly ? (
                <button
                  type="button"
                  className={'sk-wiggle' + (spot?.id === 'copy' ? ' on' : '')}
                  onPointerEnter={event => enter('copy', event)}
                  onClick={() => void window.actionBar.runItem('copy')}
                >
                  <Copy size={17} />复制
                </button>
              ) : (
                <button
                  type="button"
                  className={'sk-wiggle icon-only' + (spot?.id === 'more' ? ' on' : menu ? ' act' : '')}
                  aria-label="更多动作与设置"
                  aria-haspopup="menu"
                  aria-expanded={menu}
                  onPointerEnter={event => enter('more', event)}
                  onClick={() => toggleMenu(!menu)}
                >
                  <Ellipsis size={17} />
                </button>
              )}
            </motion.span>
          )}
        </AnimatePresence>
        {sending && <motion.span className="ab-progress" initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ duration: 0.42, ease: 'easeOut' }} />}
      </motion.div>

      <AnimatePresence>
        {fastCard && !sending && <FastApiCard key="fast-card" card={fastCard} side={layout.menu} />}
        {menu && !fastCard && !sending && (
          <motion.div
            key="menu"
            className={'ab-menu ' + layout.menu}
            role="menu"
            aria-label="更多动作"
            style={{
              width: BAR_MENU.width,
              padding: BAR_MENU.pad,
              left: 16 + Math.max(0, (capsule.current?.offsetWidth || 0) - BAR_MENU.width),
              [layout.menu === 'above' ? 'bottom' : 'top']: 36 + 40 + BAR_MENU.gap
            }}
            initial={{ opacity: 0, y: layout.menu === 'above' ? 6 : -6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.1 } }}
            transition={spring}
            onPointerLeave={() => setRow(null)}
          >
            {more.map(item => (
              <button
                key={`${item.kind}:${item.id}`}
                type="button"
                className={row === item.id ? 'on' : undefined}
                role="menuitem"
                style={{ height: BAR_MENU.row }}
                disabled={Boolean(state?.busy || pressed)}
                onPointerEnter={() => setRow(item.id)}
                onClick={() => triggerItem(item)}
              >
                {row === item.id && <Glide id="ab-menu-row" className={'ab-menu-on' + (pressed === item.id ? ' pressed' : '')} />}
                <ActionIcon id={item.icon} size={16} className="ab-menu-icon" />
                <span className="ab-menu-name">{item.name}</span>
                <span className="ab-menu-dim mono">{item.target ? targetLabels[item.target] : ''}</span>
              </button>
            ))}
            {more.length > 0 && <span className="ab-menu-sep" style={{ height: BAR_MENU.sep }} />}
            <button type="button" role="menuitem" style={{ height: BAR_MENU.row }} onPointerEnter={() => setRow('settings')} onClick={() => window.actionBar.settings()}>
              {row === 'settings' && <Glide id="ab-menu-row" className="ab-menu-on" />}
              <SlidersHorizontal size={16} className="ab-menu-icon" />
              <span className="ab-menu-name">配置动作条…</span>
              <span className="ab-menu-dim mono">⌘,</span>
            </button>
          </motion.div>
        )}
        {tip && !menu && !fastCard && !sending && (
          <motion.div
            key="tip"
            ref={tipBox}
            className={'ab-tip ' + tipSide}
            role="tooltip"
            initial={{ opacity: 0, y: tipSide === 'above' ? 3 : -3, x: tipX }}
            animate={{ opacity: 1, y: 0, x: tipX }}
            exit={{ opacity: 0, transition: { duration: 0.1 } }}
            transition={spring}
          >
            {display === 'icon' && tipItem && <span className="ab-tip-name">{tipItem.name}</span>}
            {tipItem?.kind === 'translate' ? (
              <>
                打开翻译窗<span className="ab-tip-dim">· 可改词或替换选区</span>
              </>
            ) : tipItem?.kind === 'note' ? (
              <>
                存入便签<span className="ab-tip-dim">· 追加到浮动便签</span>
              </>
            ) : tipItem?.target ? (
              <>
                <Badge target={tipItem.target} dark />
                {targetLabels[tipItem.target]}
                <span className="ab-tip-dim">· {tipItem.target === 'api' ? '原地快答' : tipItem.mode === 'edit' ? '先编辑' : '直接发送'}</span>
              </>
            ) : (
              <>更多动作与设置</>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
