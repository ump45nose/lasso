import { useEffect, useRef, useState } from 'react';
import type { VoiceCapsuleAPI, VoiceShellState } from '../../shared/voice';
import { useAppearance } from '../fonts';
import {
  Camera,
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
  lastError: null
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
      engine.stopListening(false);
      engine.stopPlayback();
    };
  }, []);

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

  const PhaseIcon = (() => {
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

  const bodyText = shell.subtitle || shell.statusText || '开口说话，或附一张截图一起聊';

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
              <span className="vc-phase">{phaseText}</span>
            </div>
            <div className="vc-sub">{bodyText}</div>
          </div>

          <div className="vc-wave" aria-hidden="true">
            {WEIGHTS.map((w, idx) => (
              <span
                key={idx}
                className="vc-bar"
                style={{ height: `${Math.max(4, Math.round(20 * level * w))}px` }}
              />
            ))}
          </div>
        </div>

        {shell.attachment && (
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
        </div>
      </div>
    </div>
  );
}
