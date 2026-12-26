import { useEffect, useRef, useState } from 'react';
import type { VoiceCapsuleAPI, VoiceShellState } from '../../shared/voice';
import { useAppearance } from '../fonts';
import {
  Camera,
  Check,
  CircleAlert,
  ClipboardPaste,
  Ellipsis,
  Mic,
  Settings,
  Timer,
  Video,
  Volume2,
  X
} from '../icons';
import { LassoVoiceAudioEngine } from './voice-engine';
import './voice.css';

declare global {
  interface Window {
    voiceCapsule: VoiceCapsuleAPI;
  }
}

const INITIAL: VoiceShellState = {
  phase: 'idle',
  level: 0.1,
  personaName: 'Lasso 语音',
  activePresetTitle: '',
  activeChannelLabel: 'Gemini 网页端',
  statusText: '按快捷键随时开口聊',
  subtitle: '',
  sessionTitle: '',
  isScheduledSession: false,
  snoozeUntilIso: null,
  attachment: null,
  lastError: null,
  sessionMode: 'chat',
  sessionLanguage: 'zh',
  reviewProgress: null,
  pendingReviewSummary: null
};

const WEIGHTS = [0.45, 0.8, 1.0, 0.72, 0.9, 0.5];

export function VoiceCapsule() {
  const [shell, setShell] = useState<VoiceShellState>(INITIAL);
  const [level, setLevel] = useState(0.12);
  const engineRef = useRef<LassoVoiceAudioEngine | null>(null);

  useAppearance(shell.fonts);

  useEffect(() => {
    document.documentElement.classList.add('voice-capsule-page');
    const engine = new LassoVoiceAudioEngine(lvl => setLevel(lvl));
    engineRef.current = engine;

    void window.voiceCapsule.getShell().then(next => {
      setShell(next);
      setLevel(next.level);
    });

    const offs = [
      window.voiceCapsule.onShellState(next => {
        setShell(next);
        if (next.phase === 'thinking') setLevel(0.28);
        else if (next.phase === 'idle' || next.phase === 'snoozed') setLevel(0.08);
        else setLevel(Math.max(0.12, next.level));
      }),
      window.voiceCapsule.onStartListen(payload => {
        void engine.startListening(payload);
      }),
      window.voiceCapsule.onStopListen(keep => engine.stopListening(keep)),
      window.voiceCapsule.onSound(command => engine.soundCommand(command)),
      window.voiceCapsule.onPlayChunk(payload => engine.enqueueChunk(payload)),
      window.voiceCapsule.onStopPlayback(() => engine.stopPlayback())
    ];

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') void window.voiceCapsule.cancel();
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      offs.forEach(fn => fn());
      window.removeEventListener('keydown', onKeyDown);
      engine.dispose();
    };
  }, []);

  const mode = shell.sessionMode ?? 'chat';
  const lang = shell.sessionLanguage ?? 'zh';
  const pending = shell.pendingReviewSummary ?? null;
  const saving = Boolean(pending?.saving);
  const saveError = pending?.saveError ?? null;

  const phaseText = (() => {
    switch (shell.phase) {
      case 'listening':
        return '倾听中';
      case 'thinking':
        return '思考中';
      case 'speaking':
        return shell.sessionTitle || '说话中';
      case 'snoozed':
        return '稍后再叫';
      default:
        return '待机';
    }
  })();

  const headBadge = (() => {
    if (mode === 'review') {
      if (shell.reviewProgress) {
        const kindLabel = shell.reviewProgress.kind === 'weekly' ? '每周复盘' : '每日复盘';
        return `${kindLabel} · ${shell.reviewProgress.step}/3 ${shell.reviewProgress.stepLabel}`;
      }
      return `语音复盘 · ${phaseText}`;
    }
    if (mode === 'review_invite') return '晚间复盘邀约';
    if (mode === 'review_confirm') return '确认写入补充';
    return phaseText;
  })();

  const PhaseIcon = (() => {
    if (mode === 'review_confirm') return saveError ? CircleAlert : Check;
    switch (shell.phase) {
      case 'thinking':
        return Ellipsis;
      case 'speaking':
        return Volume2;
      case 'snoozed':
        return Timer;
      default:
        return Mic;
    }
  })();

  const showWave = mode !== 'review_confirm' || shell.phase === 'listening' || shell.phase === 'speaking';

  const bodyText = (() => {
    if (mode === 'review_confirm') {
      if (shell.subtitle) return shell.subtitle;
      if (shell.statusText) return shell.statusText;
      if (pending?.bullets.length) {
        return `整理了 ${pending.bullets.length} 条要点：${pending.bullets.join('；')}`;
      }
      return '确认是否将本次语音补充写入复盘？';
    }
    return shell.subtitle || shell.statusText || '开口说话，或附一张截图一起聊';
  })();

  return (
    <div className="vc-root">
      <div className="vc-card">
        <div className="vc-top">
          <button
            type="button"
            className="vc-orb"
            aria-label="开始或打断语音对话"
            title="开始 / 打断对话"
            onClick={() => void window.voiceCapsule.triggerTalk()}
          >
            <PhaseIcon size={16} />
          </button>

          <div className="vc-body">
            <div className="vc-head">
              <span className="vc-name">{shell.personaName}</span>
              <span className="vc-phase">{headBadge}</span>
              {mode !== 'review_confirm' && (
                <button
                  type="button"
                  className={`vc-lang ${lang === 'en' ? 'en' : ''}`}
                  aria-label="切换中文或英语模式"
                  title={lang === 'en' ? '当前英语模式，点击切换中文' : '当前中文模式，点击切换英语'}
                  onClick={() => void window.voiceCapsule.toggleSessionLanguage()}
                >
                  {lang === 'en' ? 'EN' : '中'}
                </button>
              )}
            </div>
            {mode === 'review_confirm' && pending ? (
              <>
                <ul className="vc-review-bullets" aria-label="待写入的复盘要点" tabIndex={0}>
                  {pending.bullets.map((bullet, index) => <li key={index}>{bullet}</li>)}
                </ul>
                {pending.memoryCandidates.length > 0 && (
                  <div className="vc-memory-hint">另提议 {pending.memoryCandidates.length} 条待确认记忆</div>
                )}
              </>
            ) : <div className="vc-sub">{bodyText}</div>}
            {mode === 'review_confirm' && saveError && (
              <div className="vc-err" role="alert" title={saveError}>
                <CircleAlert size={12} />
                <span>{saveError}</span>
              </div>
            )}
          </div>

          {showWave && (
            <div className="vc-wave" aria-hidden="true">
              {WEIGHTS.map((w, idx) => (
                <span
                  key={idx}
                  className="vc-bar"
                  style={{ height: `${Math.max(4, Math.round(20 * level * w))}px` }}
                />
              ))}
            </div>
          )}
        </div>

        {mode === 'chat' && shell.attachment && (
          <div className="vc-attach-strip">
            <img className="vc-attach-thumb" src={shell.attachment.thumbnail} alt="" />
            <span className="vc-attach-label">{shell.attachment.label} · 下一句语音将连同此图一起发送</span>
            <button
              type="button"
              className="vc-ib"
              aria-label="移除截图附件"
              onClick={() => void window.voiceCapsule.clearAttachment()}
            >
              <X size={12} />
            </button>
          </div>
        )}

        <div className="vc-foot">
          {mode === 'review' ? (
            <>
              <div className="vc-tools">
                <button
                  type="button"
                  className="vc-ib"
                  onClick={() => void window.voiceCapsule.skipReviewTopic()}
                >
                  跳过此项
                </button>
                <button
                  type="button"
                  className="vc-ib"
                  onClick={() => void window.voiceCapsule.finishReviewNow()}
                >
                  立刻收尾
                </button>
              </div>
              <div className="vc-actions">
                <button
                  type="button"
                  className="vc-btn-pri"
                  onClick={() => void window.voiceCapsule.cancel()}
                >
                  结束
                </button>
              </div>
            </>
          ) : mode === 'review_invite' ? (
            <>
              <div className="vc-tools">
                <button
                  type="button"
                  className="vc-ib"
                  onClick={() => void window.voiceCapsule.acceptReviewInvite('en')}
                >
                  用英语聊
                </button>
              </div>
              <div className="vc-actions">
                <button
                  type="button"
                  className="vc-btn-sec"
                  onClick={() => void window.voiceCapsule.cancel()}
                >
                  明天再说
                </button>
                <button
                  type="button"
                  className="vc-btn-pri"
                  onClick={() => void window.voiceCapsule.acceptReviewInvite('zh')}
                >
                  开始聊聊
                </button>
              </div>
            </>
          ) : mode === 'review_confirm' ? (
            <>
              <div className="vc-tools">
                <button
                  type="button"
                  className="vc-ib"
                  disabled={saving}
                  onClick={() => void window.voiceCapsule.continueReviewFromConfirm()}
                >
                  继续补充
                </button>
              </div>
              <div className="vc-actions">
                <button
                  type="button"
                  className="vc-btn-sec"
                  disabled={saving}
                  onClick={() => void window.voiceCapsule.dismissSaveReviewNote()}
                >
                  不写入
                </button>
                <button
                  type="button"
                  className="vc-btn-pri"
                  disabled={saving}
                  onClick={() => void window.voiceCapsule.confirmSaveReviewNote()}
                >
                  {saving ? '写入中…' : saveError ? '重试写入' : '确认写入'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="vc-tools">
                <button
                  type="button"
                  className="vc-ib"
                  aria-label="区域截图附给语音"
                  title="截图附给语音"
                  onClick={() => void window.voiceCapsule.captureAreaForVoice()}
                >
                  <Camera size={13} />
                  <span>截图</span>
                </button>
                <button
                  type="button"
                  className="vc-ib"
                  aria-label="附加剪贴板图片"
                  title="附剪贴板图片"
                  onClick={() => void window.voiceCapsule.attachClipboardImage()}
                >
                  <ClipboardPaste size={13} />
                </button>
                <button
                  type="button"
                  className="vc-ib"
                  aria-label="打开屏幕录制"
                  title="打开屏幕录制"
                  onClick={() => void window.voiceCapsule.openRecordingPanel()}
                >
                  <Video size={13} />
                </button>
                <button
                  type="button"
                  className="vc-ib"
                  aria-label="打开语音设置"
                  title="语音设置"
                  onClick={() => void window.voiceCapsule.openVoiceSettings()}
                >
                  <Settings size={13} />
                </button>
              </div>

              <div className="vc-actions">
                {(shell.isScheduledSession || shell.phase === 'snoozed') && (
                  <button
                    type="button"
                    className="vc-btn-sec"
                    onClick={() => void window.voiceCapsule.snooze(10)}
                  >
                    延后 10 分钟
                  </button>
                )}
                <button
                  type="button"
                  className="vc-btn-pri"
                  onClick={() => void window.voiceCapsule.cancel()}
                >
                  {shell.phase === 'snoozed' ? '取消提醒' : '结束'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
