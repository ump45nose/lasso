import { useCallback, useEffect, useState } from 'react';
import type {
  VoiceAudioOutput,
  VoiceConfig,
  VoiceGeminiCatalog,
  VoiceLanguage,
  VoiceScheduleBrain,
  VoiceScheduleCalendarMode,
  VoiceScheduleRule,
  VoiceScheduleSound,
  VoiceSoundCatalog,
  VoiceSoundChoice,
  VoiceSoundScene,
  VoiceSecretKey,
  VoiceSecretStatus,
  VoiceSessionRecord,
  VoiceSnapshot,
  VoiceTTSProvider
} from '../../shared/voice';
import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  ExternalLink,
  KeyRound,
  Loader2,
  Mic,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2
} from '../icons';
import { Segmented, SelectBox, SubNav, SubPane, useSubNav } from '../motion';
import { defaultScheduleSound } from '../../shared/voice';
import { Switch } from '../Switch';
import './voice.css';

type VoiceSub = 'channels' | 'voice' | 'schedules' | 'persona' | 'history' | 'sources';

const SUB_TABS: readonly (readonly [VoiceSub, string])[] = [
  ['channels', '网页与渠道'],
  ['voice', '声音与词典'],
  ['schedules', '定时播报'],
  ['persona', '人设与记忆'],
  ['history', '复盘与记录'],
  ['sources', '外部数据']
];

function formatRecordTitle(record: VoiceSessionRecord): string {
  if (record.kind === 'daily_review') return record.reviewDate ? `每日复盘 · ${record.reviewDate}` : '每日复盘';
  if (record.kind === 'weekly_review') return record.reviewDate ? `每周复盘 · ${record.reviewDate}` : '每周复盘';
  return '语音对话';
}

function formatRecordTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const PROVIDER_OPTIONS: readonly (readonly [VoiceTTSProvider, string])[] = [
  ['gemini_native', 'Gemini 原生声线'],
  ['openai_compatible', '开放语音接口'],
  ['fish', 'Fish Audio'],
  ['local_mlx', '本机离线引擎 (MLX)'],
  ['colab_studio', '远端微调服务']
];

const SCHEDULE_BRAIN_OPTIONS: readonly (readonly [VoiceScheduleBrain, string])[] = [
  ['auto', '自动（优先 Gemini 网页，失败回退接口）'],
  ['gemini_web', '仅 Gemini 网页端'],
  ['api', '仅开放模型接口']
];

const SCHEDULE_CALENDAR_MODES: readonly (readonly [VoiceScheduleCalendarMode, string])[] = [
  ['weekdays', '按星期'],
  ['cn_workday', '中国工作日'],
  ['cn_offday', '双休与节假日']
];

const WEEKDAYS = [
  { day: 1, label: '一' },
  { day: 2, label: '二' },
  { day: 3, label: '三' },
  { day: 4, label: '四' },
  { day: 5, label: '五' },
  { day: 6, label: '六' },
  { day: 0, label: '日' }
];

function SecretRow(props: {
  label: string;
  sub?: string;
  secretKey: VoiceSecretKey;
  status: VoiceSecretStatus[VoiceSecretKey];
  onSaved: (next: VoiceSecretStatus) => void;
}) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const badge =
    props.status === 'stored'
      ? { text: '已本地加密', cls: 'ok' }
      : props.status === 'env'
        ? { text: '环境变量提供', cls: 'ok' }
        : { text: '未配置', cls: 'warn' };

  return (
    <div className="l-set-row col">
      <div className="l-row">
        <div className="l-set-row-main">
          <div className="l-set-row-name">{props.label}</div>
          {props.sub && <div className="l-set-row-sub">{props.sub}</div>}
        </div>
        <span className={`vs-badge ${badge.cls}`}>
          <KeyRound size={11} />
          {badge.text}
        </span>
      </div>
      <div className="l-row">
        <input
          type="password"
          className="l-input mono"
          style={{ flex: 1 }}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder={props.status === 'missing' ? '粘贴密钥后点击保存' : '输入新密钥以覆盖保存'}
        />
        <button
          type="button"
          className="l-btn small"
          disabled={busy || !draft.trim()}
          onClick={async () => {
            setBusy(true);
            try {
              const next = await window.desktop.voiceSetSecret(props.secretKey, draft.trim());
              props.onSaved(next);
              setDraft('');
            } finally {
              setBusy(false);
            }
          }}
        >
          <Check size={13} />
          <span>保存</span>
        </button>
        {props.status === 'stored' && (
          <button
            type="button"
            className="l-ghost small"
            aria-label="清除本地密钥"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const next = await window.desktop.voiceClearSecret(props.secretKey);
                props.onSaved(next);
              } finally {
                setBusy(false);
              }
            }}
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>
    </div>
  );
}

function SoundNumber({ label, value, min = 0, max, change }: {
  label: string; value: number; min?: number; max: number; change: (n: number) => void;
}) {
  return (
    <label className="vs-sound-number l-set-row-sub">
      {label}
      <input className="l-input mono" type="number" min={min} max={max} value={value}
        onChange={e => change(Math.min(max, Math.max(min, Math.round(Number(e.target.value)))))} />
    </label>
  );
}

function ScheduleSounds({ rule, catalog, playing, patch }: {
  rule: VoiceScheduleRule;
  catalog: VoiceSoundCatalog;
  playing: VoiceSnapshot['playingSound'];
  patch: (fn: (rule: VoiceScheduleRule) => void) => void;
}) {
  const sound = rule.sound;
  const scene = sound?.scene ?? (rule.id === 'bedtime-reminder' ? 'bedtime' : 'wake');
  const night = sound?.scene === 'bedtime' ? sound.night : undefined;
  const change = (fn: (s: VoiceScheduleSound) => void) => patch(r => { if (r.sound) fn(r.sound); });
  const row = (kind: VoiceSoundScene, choice?: VoiceSoundChoice) => {
    const label = { wake: '起床声', bedtime: '睡前声', night: '夜间遮噪' }[kind];
    const entries = catalog.sounds.filter(s => s.scene === kind);
    const active = playing?.ruleId === rule.id && playing.scene === kind;
    const missing = choice && !entries.some(s => s.id === choice.id);
    return (
      <div className="vs-sound-row">
        <span className="l-set-row-name">{label}</span>
        <SelectBox label={label} value={choice?.id ?? ''} placeholder="声音已失效"
          options={[[ '', entries.length || choice ? '关闭' : '暂无声音' ], ...entries.map(s => [s.id, s.title] as const)]}
          disabled={!entries.length && !choice}
          onChange={id => patch(r => {
            if (kind === 'night') {
              if (r.sound?.scene !== 'bedtime') return;
              if (id) r.sound.night = { volume: 12, until: '07:00', ...r.sound.night, id };
              else delete r.sound.night;
            } else if (!id) delete r.sound;
            else r.sound = r.sound ? { ...r.sound, id } : defaultScheduleSound(kind, id);
          })} />
        {choice && <SoundNumber label="音量" value={choice.volume} max={100}
          change={n => change(s => {
            if (kind !== 'night') s.volume = n;
            else if (s.scene === 'bedtime' && s.night) s.night.volume = n;
          })} />}
        <button type="button" className="l-btn small" disabled={!active && (!choice || missing || !!playing)}
          onClick={() => void (active ? window.desktop.voiceCancel() : window.desktop.voicePreviewSound(rule.id, kind))}>
          {active ? '停止' : '试听'}
        </button>
        {active && !playing.preview && kind === 'wake' && (
          <button type="button" className="l-btn small" onClick={() => void window.desktop.voiceSnooze(10)}>10 分钟后再叫醒</button>
        )}
      </div>
    );
  };
  return (
    <div className="l-set-row col vs-sounds" data-scene={scene}>
      {row(scene, sound)}
      {sound && <>
        <div className="vs-sound-fields">
          {sound.scene === 'wake'
            ? <SoundNumber label="提前（分）" value={sound.leadMinutes} min={1} max={1439}
                change={n => change(s => {
                  if (s.scene !== 'wake') return;
                  if (s.fadeInSeconds === s.leadMinutes * 60) s.fadeInSeconds = n * 60;
                  s.leadMinutes = n;
                })} />
            : <SoundNumber label="时长（分）" value={sound.durationMinutes} min={1} max={1440}
                change={n => change(s => { if (s.scene === 'bedtime') s.durationMinutes = n; })} />}
          <SoundNumber label="淡入（秒）" value={sound.fadeInSeconds} max={86400} change={n => change(s => s.fadeInSeconds = n)} />
          <SoundNumber label="淡出（秒）" value={sound.fadeOutSeconds} max={86400} change={n => change(s => s.fadeOutSeconds = n)} />
        </div>
        <div className="l-set-row-sub">
          {scene === 'wake' ? '叫醒前渐强，播报时自动压低，对话结束后淡出。' : '对话结束后播放，淡出时间计入总时长。'}
          音量仅调节场景声。
        </div>
        {scene === 'bedtime' && row('night', night)}
        {night && <div className="vs-sound-fields">
          <span className="l-set-row-sub">睡前声结束后接着播到</span>
          {night.until.split(':').map((part, i) => (
            <SoundNumber key={i} label={i ? '分' : '时'} value={Number(part)} max={i ? 59 : 23}
              change={n => change(s => {
                if (s.scene !== 'bedtime' || !s.night) return;
                const parts = s.night.until.split(':');
                parts[i] = String(n).padStart(2, '0');
                s.night.until = parts.join(':');
              })} />
          ))}
        </div>}
      </>}
    </div>
  );
}

export function VoiceSettingsPane(props: {
  shortcutLabel: string;
  onOpenShortcuts: () => void;
  notify: (status: { ok?: boolean; error?: string }) => void;
}) {
  const [sub, setSub] = useSubNav<VoiceSub>('channels');
  const [snap, setSnap] = useState<VoiceSnapshot | null>(null);
  const [outputs, setOutputs] = useState<VoiceAudioOutput[]>([]);
  const [sounds, setSounds] = useState<VoiceSoundCatalog>({ sounds: [], error: null });
  const reloadSounds = () => window.desktop.voiceSoundCatalog().then(setSounds);
  useEffect(() => { if (sub === 'schedules') void reloadSounds(); }, [sub]);
  const [catalog, setCatalog] = useState<VoiceGeminiCatalog | null>(null);
  const [notice, setNotice] = useState<{ err?: boolean; text: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [sampleText, setSampleText] = useState('你好呀，今天天气不错，要不要先看看上午的安排？');
  const [newDisplay, setNewDisplay] = useState('');
  const [newSpoken, setNewSpoken] = useState('');
  const [personaDraft, setPersonaDraft] = useState('');
  const [newFact, setNewFact] = useState('');
  const [expandedTranscripts, setExpandedTranscripts] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const stop = window.desktop.onVoiceSnapshot(next => {
      if (active) setSnap(next);
    });
    void window.desktop.voiceSnapshot().then(next => {
      if (active) {
        setSnap(next);
        setPersonaDraft(next.personaMarkdown);
      }
    });
    void window.desktop.voiceListOutputs().then(list => {
      if (active) setOutputs(list);
    });
    return () => {
      active = false;
      stop();
    };
  }, []);

  const updateConfig = useCallback(
    (updater: (draft: VoiceConfig) => void) => {
      setSnap(prev => {
        if (!prev) return prev;
        const draft = structuredClone(prev.config);
        updater(draft);
        void window.desktop
          .voiceSaveConfig(draft)
          .then(() => props.notify({ ok: true }))
          .catch(err => props.notify({ error: err instanceof Error ? err.message : String(err) }));
        return { ...prev, config: draft };
      });
    },
    [props]
  );

  if (!snap) {
    return (
      <div className="l-set-group">
        <div className="l-set-card">
          <div className="l-set-row">
            <span className="l-set-row-sub">正在加载语音助手配置…</span>
          </div>
        </div>
      </div>
    );
  }

  const { config } = snap;
  const defaultLanguage: VoiceLanguage = config.defaultLanguage === 'en' ? 'en' : 'zh';
  const history = snap.history ?? [];
  const outputOptions: Array<readonly [string, string]> = [
    ['', '跟随系统当前输出'],
    ...outputs.map(o => [o.name, o.isDefault ? `${o.name}（当前默认）` : o.name] as const)
  ];

  const startReview = async (kind: 'daily' | 'weekly') => {
    const key = `review-${kind}`;
    setBusyKey(key);
    setNotice(null);
    try {
      const res = await window.desktop.voiceStartReview({ kind, lang: defaultLanguage });
      if (res.error) setNotice({ err: true, text: res.error });
    } catch (err) {
      setNotice({ err: true, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <>
      <div className="vs-subnav">
        <SubNav scope="voice" label="语音助手分类" value={sub} options={SUB_TABS} onChange={setSub} />
        <div className="vs-lang-switch">
          <span className="vs-lang-lbl">默认语言</span>
          <Segmented
            label="默认对话语言"
            value={defaultLanguage}
            options={[
              ['zh', '中文'],
              ['en', 'English']
            ]}
            onChange={lang => updateConfig(d => (d.defaultLanguage = lang))}
          />
        </div>
      </div>

      {notice && <div className={`vs-notice ${notice.err ? 'err' : ''}`}>{notice.text}</div>}

      {/* 1. 网页与渠道 */}
      <SubPane scope="voice" id="channels" active={sub === 'channels'}>
        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>全局开关与快捷入口</span>
            <span className="r">快捷键：{props.shortcutLabel || '未绑定'}</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">启用后台定时播报与语音助手</div>
                <div className="l-set-row-sub">共用 Lasso 已登录的 Gemini 网页会话；对话时可随时附带区域截图或打开录屏</div>
              </div>
              <Switch
                label="启用语音助手"
                value={config.enabled}
                change={() => updateConfig(d => (d.enabled = !d.enabled))}
              />
            </div>
            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">快捷键实时对话通道</div>
                <div className="l-set-row-sub">按下语音对话快捷键时默认使用哪个大脑</div>
              </div>
              <Segmented
                label="实时对话通道"
                value={config.brains.interactiveChannel}
                options={[
                  ['gemini_web', 'Gemini 网页端'],
                  ['api', '模型接口']
                ]}
                onChange={v => updateConfig(d => (d.brains.interactiveChannel = v))}
              />
            </div>
            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">语音对话快捷键</div>
                <div className="l-set-row-sub">统一在「快捷键与同步」里调整，避免与其他桌面动作冲突</div>
              </div>
              <button type="button" className="l-btn small" onClick={props.onOpenShortcuts}>
                前往修改快捷键
              </button>
            </div>
          </div>
        </div>

        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>Gemini 网页端（共用 Lasso 登录态）</span>
            <span className="r">{snap.geminiStatus.loggedIn ? '已登录就绪' : '待检测或登录'}</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row col">
              <div className="l-wrap">
                <button
                  type="button"
                  className="l-btn small"
                  onClick={() => void window.desktop.voiceOpenGeminiLogin()}
                >
                  <ExternalLink size={13} />
                  <span>打开 Gemini 登录窗</span>
                </button>
                <button
                  type="button"
                  className="l-btn small"
                  disabled={busyKey === 'check'}
                  onClick={async () => {
                    setBusyKey('check');
                    setNotice(null);
                    try {
                      const st = await window.desktop.voiceCheckGeminiStatus();
                      setNotice({
                        err: !st.loggedIn,
                        text: st.loggedIn ? 'Gemini 网页端已登录就绪。' : st.error || '尚未检测到登录态，请先登录。'
                      });
                    } finally {
                      setBusyKey(null);
                    }
                  }}
                >
                  <RefreshCw size={13} />
                  <span>{busyKey === 'check' ? '检测中…' : '检测登录'}</span>
                </button>
                <button
                  type="button"
                  className="l-btn small"
                  onClick={async () => {
                    const res = await window.desktop.voiceBindGeminiUrl();
                    setNotice(res.error ? { err: true, text: res.error } : { text: '已绑定当前登录窗的角色/对话链接。' });
                  }}
                >
                  <span>绑定当前角色/对话</span>
                </button>
                <button
                  type="button"
                  className="l-ghost small"
                  onClick={() => {
                    void window.desktop.voiceResetGeminiConversation();
                    setNotice({ text: '下次实时语音将在新对话中开始。' });
                  }}
                >
                  <RotateCcw size={13} />
                  <span>新对话</span>
                </button>
              </div>

              <div className="l-set-row-sub">入口链接（主页、自定义角色 Gem 或固定对话）</div>
              <input
                className="l-input mono"
                value={config.brains.geminiWeb.targetUrl}
                onChange={e => updateConfig(d => (d.brains.geminiWeb.targetUrl = e.target.value))}
                placeholder="https://gemini.google.com/app"
              />
            </div>

            <div className="l-set-row col">
              <div className="l-row">
                <div className="l-set-row-main">
                  <div className="l-set-row-name">网页模型与思考档位</div>
                  <div className="l-set-row-sub">留空则跟随网页当前所选模型</div>
                </div>
                <button
                  type="button"
                  className="l-btn small"
                  disabled={busyKey === 'cat'}
                  onClick={async () => {
                    setBusyKey('cat');
                    setNotice(null);
                    try {
                      const cat = await window.desktop.voiceFetchGeminiCatalog();
                      setCatalog(cat);
                      setNotice({ text: `已读取 ${cat.models.length} 个模型、${cat.efforts.length} 个思考档位。` });
                    } catch (err) {
                      setNotice({ err: true, text: err instanceof Error ? err.message : String(err) });
                    } finally {
                      setBusyKey(null);
                    }
                  }}
                >
                  {busyKey === 'cat' ? '读取中…' : '读取网页选项'}
                </button>
              </div>
              <div className="l-grid-equal">
                {catalog?.models.length ? (
                  <SelectBox
                    label="网页模型"
                    value={config.brains.geminiWeb.model}
                    options={[['', '跟随网页默认'], ...catalog.models.map(m => [m.id, m.label] as const)]}
                    onChange={v => updateConfig(d => (d.brains.geminiWeb.model = v))}
                  />
                ) : (
                  <input
                    className="l-input"
                    value={config.brains.geminiWeb.model}
                    onChange={e => updateConfig(d => (d.brains.geminiWeb.model = e.target.value))}
                    placeholder="网页模型名（留空默认）"
                  />
                )}
                {catalog?.efforts.length ? (
                  <SelectBox
                    label="思考强度"
                    value={config.brains.geminiWeb.effort}
                    options={[['', '跟随网页默认'], ...catalog.efforts.map(e => [e.id, e.label] as const)]}
                    onChange={v => updateConfig(d => (d.brains.geminiWeb.effort = v))}
                  />
                ) : (
                  <input
                    className="l-input"
                    value={config.brains.geminiWeb.effort}
                    onChange={e => updateConfig(d => (d.brains.geminiWeb.effort = e.target.value))}
                    placeholder="思考档位（留空默认）"
                  />
                )}
              </div>
            </div>

            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">边出字边按句朗读</div>
                <div className="l-set-row-sub">第一句刚生成完即刻合成播放，显著减少网页回复等待感</div>
              </div>
              <Switch
                label="边出字边按句朗读"
                value={config.brains.geminiWeb.streamSpeakBySentence}
                change={() => updateConfig(d => (d.brains.geminiWeb.streamSpeakBySentence = !d.brains.geminiWeb.streamSpeakBySentence))}
              />
            </div>

            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">实时语音连续留在同一会话</div>
                <div className="l-set-row-sub">保持多轮上下文衔接；定时播报始终独立开启新会话</div>
              </div>
              <Switch
                label="实时语音连续留在同一会话"
                value={config.brains.geminiWeb.reuseConversationForInteractive}
                change={() =>
                  updateConfig(d => (d.brains.geminiWeb.reuseConversationForInteractive = !d.brains.geminiWeb.reuseConversationForInteractive))
                }
              />
            </div>
          </div>
        </div>

        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>开放标准模型接口（备用 / 低延迟通道）</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">启用模型接口通道</div>
                <div className="l-set-row-sub">网页未登录时自动兜底；支持带截图多模态提问</div>
              </div>
              <Switch
                label="启用模型接口通道"
                value={config.brains.api.enabled}
                change={() => updateConfig(d => (d.brains.api.enabled = !d.brains.api.enabled))}
              />
            </div>
            <div className="l-set-row col">
              <input
                className="l-input mono"
                value={config.brains.api.baseUrl}
                onChange={e => updateConfig(d => (d.brains.api.baseUrl = e.target.value))}
                placeholder="https://api.openai.com/v1"
              />
              <div className="l-grid-equal">
                <input
                  className="l-input mono"
                  value={config.brains.api.model}
                  onChange={e => updateConfig(d => (d.brains.api.model = e.target.value))}
                  placeholder="主模型"
                />
                <input
                  className="l-input mono"
                  value={config.brains.api.fallbackModel}
                  onChange={e => updateConfig(d => (d.brains.api.fallbackModel = e.target.value))}
                  placeholder="备用模型（可选）"
                />
              </div>
            </div>
            <SecretRow
              label="模型接口密钥"
              secretKey="llmApiKey"
              status={snap.secretStatus.llmApiKey}
              onSaved={secretStatus => setSnap(prev => (prev ? { ...prev, secretStatus } : prev))}
            />
          </div>
        </div>
      </SubPane>

      {/* 2. 声音与词典 */}
      <SubPane scope="voice" id="voice" active={sub === 'voice'}>
        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>发声声线预设</span>
            <span className="r">点右侧试听按钮即时验证</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row col">
              <div className="l-set-row-sub">试听文本（会自动应用下方发音词典）</div>
              <input
                className="l-input"
                value={sampleText}
                onChange={e => setSampleText(e.target.value)}
              />
            </div>

            {config.tts.presets.map(preset => {
              const active = preset.id === config.tts.activePresetId;
              return (
                <div key={preset.id} className="l-set-row col">
                  <div className="l-row">
                    <button
                      type="button"
                      className={`vs-pill ${active ? 'on' : ''}`}
                      onClick={() => updateConfig(d => (d.tts.activePresetId = preset.id))}
                    >
                      {active ? '当前使用' : '选用'}
                    </button>
                    <input
                      className="l-input"
                      style={{ flex: 1 }}
                      value={preset.title}
                      onChange={e =>
                        updateConfig(d => {
                          const p = d.tts.presets.find(x => x.id === preset.id);
                          if (p) p.title = e.target.value;
                        })
                      }
                    />
                    <button
                      type="button"
                      className="l-btn small"
                      disabled={busyKey !== null}
                      onClick={async () => {
                        setBusyKey(preset.id);
                        setNotice(null);
                        try {
                          const res = await window.desktop.voiceTestSpeak(sampleText, preset.id);
                          if (res.error) setNotice({ err: true, text: res.error });
                        } finally {
                          setBusyKey(null);
                        }
                      }}
                    >
                      <Play size={12} />
                      <span>{busyKey === preset.id ? '合成中…' : '试听'}</span>
                    </button>
                    {config.tts.presets.length > 1 && (
                      <button
                        type="button"
                        className="l-ghost small"
                        aria-label="删除声线"
                        onClick={() =>
                          updateConfig(d => {
                            d.tts.presets = d.tts.presets.filter(x => x.id !== preset.id);
                            if (d.tts.activePresetId === preset.id && d.tts.presets[0]) {
                              d.tts.activePresetId = d.tts.presets[0].id;
                            }
                          })
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                  <div className="l-grid-equal">
                    <SelectBox
                      compact
                      label="声线引擎"
                      value={preset.provider}
                      options={PROVIDER_OPTIONS}
                      onChange={v =>
                        updateConfig(d => {
                          const p = d.tts.presets.find(x => x.id === preset.id);
                          if (p) p.provider = v;
                        })
                      }
                    />
                    <div className="l-row">
                      <input
                        className="l-input mono"
                        style={{ flex: 1 }}
                        value={preset.model}
                        placeholder="模型名"
                        onChange={e =>
                          updateConfig(d => {
                            const p = d.tts.presets.find(x => x.id === preset.id);
                            if (p) p.model = e.target.value;
                          })
                        }
                      />
                      <input
                        className="l-input mono"
                        style={{ width: 110 }}
                        value={preset.voiceId}
                        placeholder="声线名"
                        onChange={e =>
                          updateConfig(d => {
                            const p = d.tts.presets.find(x => x.id === preset.id);
                            if (p) p.voiceId = e.target.value;
                          })
                        }
                      />
                    </div>
                  </div>
                </div>
              );
            })}

            <div className="l-set-row col">
              <div className="l-set-row-sub">Gemini 原生语音语气提示</div>
              <input
                className="l-input"
                value={config.tts.styleInstruction}
                onChange={e => updateConfig(d => (d.tts.styleInstruction = e.target.value))}
              />
            </div>

            <div className="l-set-row col">
              <div className="l-set-row-sub">英语模式发声风格指令（Gemini 原生声线）</div>
              <input
                className="l-input"
                value={config.tts.englishStyleInstruction ?? ''}
                onChange={e => updateConfig(d => (d.tts.englishStyleInstruction = e.target.value))}
                placeholder="close-mic, warm, natural conversational English, clear relaxed pace, never robotic"
              />
            </div>

            <SecretRow
              label="Gemini 语音密钥"
              sub="用于 Gemini 原生声线（Leda / Sulafat 等）"
              secretKey="geminiApiKey"
              status={snap.secretStatus.geminiApiKey}
              onSaved={secretStatus => setSnap(prev => (prev ? { ...prev, secretStatus } : prev))}
            />
          </div>

          <button
            type="button"
            className="l-add"
            onClick={() =>
              updateConfig(d => {
                d.tts.presets.push({
                  id: `preset-${Date.now()}`,
                  title: '新声线预设',
                  provider: 'gemini_native',
                  model: 'gemini-3.8-flash-tts',
                  voiceId: 'Aoede'
                });
              })
            }
          >
            <Plus size={14} />
            <span>新增声线预设</span>
          </button>
        </div>

        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>发音词典（字幕正字 ↔ 朗读防错音）</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row">
              <input
                className="l-input"
                style={{ flex: 1 }}
                value={newDisplay}
                onChange={e => setNewDisplay(e.target.value)}
                placeholder="屏幕显示正字"
              />
              <input
                className="l-input"
                style={{ flex: 1 }}
                value={newSpoken}
                onChange={e => setNewSpoken(e.target.value)}
                placeholder="朗读同音替换词"
              />
              <button
                type="button"
                className="l-btn small"
                disabled={!newDisplay.trim() || !newSpoken.trim()}
                onClick={() => {
                  updateConfig(d => {
                    d.pronunciationRules.push({
                      id: `pron-${Date.now()}`,
                      display: newDisplay.trim(),
                      spoken: newSpoken.trim(),
                      enabled: true
                    });
                  });
                  setNewDisplay('');
                  setNewSpoken('');
                }}
              >
                <Plus size={13} />
                <span>添加</span>
              </button>
            </div>
            {config.pronunciationRules.map(rule => (
              <div key={rule.id} className="l-set-row">
                <div className="l-set-row-main">
                  <div className="l-set-row-name">
                    <span>{rule.display}</span>
                    <span className="l-set-row-sub">→ 朗读作「{rule.spoken}」</span>
                  </div>
                </div>
                <Switch
                  label={`启用发音规则 ${rule.display}`}
                  value={rule.enabled}
                  change={() =>
                    updateConfig(d => {
                      const r = d.pronunciationRules.find(x => x.id === rule.id);
                      if (r) r.enabled = !r.enabled;
                    })
                  }
                />
                <button
                  type="button"
                  className="l-ghost small"
                  aria-label="删除发音规则"
                  onClick={() =>
                    updateConfig(d => {
                      d.pronunciationRules = d.pronunciationRules.filter(x => x.id !== rule.id);
                    })
                  }
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>语音转文字（听写）</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row col">
              <div className="l-grid-equal">
                <input
                  className="l-input mono"
                  value={config.asr.baseUrl}
                  onChange={e => updateConfig(d => (d.asr.baseUrl = e.target.value))}
                  placeholder="听写接口地址"
                />
                <input
                  className="l-input mono"
                  value={config.asr.model}
                  onChange={e => updateConfig(d => (d.asr.model = e.target.value))}
                  placeholder="听写模型"
                />
              </div>
            </div>
            <div className="l-set-row col">
              <div className="l-set-row-sub">英语模式听写（可选：模型留空复用默认听写模型；语言提示默认 en，留空不传）</div>
              <div className="l-grid-equal">
                <input
                  className="l-input mono"
                  value={config.asr.englishModel ?? ''}
                  onChange={e => updateConfig(d => (d.asr.englishModel = e.target.value))}
                  placeholder="英语听写模型（留空复用默认）"
                />
                <input
                  className="l-input mono"
                  value={config.asr.englishLanguageHint ?? 'en'}
                  onChange={e => updateConfig(d => (d.asr.englishLanguageHint = e.target.value))}
                  placeholder="语言提示（如 en）"
                />
              </div>
            </div>
            <SecretRow
              label="听写接口密钥"
              secretKey="asrApiKey"
              status={snap.secretStatus.asrApiKey}
              onSaved={secretStatus => setSnap(prev => (prev ? { ...prev, secretStatus } : prev))}
            />
          </div>
        </div>
      </SubPane>

      {/* 3. 定时播报 */}
      <SubPane scope="voice" id="schedules" active={sub === 'schedules'}>
        {(sounds.error || snap.soundError) && (
          <div className="vs-notice err vs-sound-error">
            <span>{sounds.error || snap.soundError}</span>
            <button type="button" className="l-btn small" onClick={() => void reloadSounds()}>重新读取</button>
          </div>
        )}
        {config.schedules.map(rule => {
          const isReviewInvite = rule.actionKind === 'review_invite';
          const calendarMode: VoiceScheduleCalendarMode = rule.calendarMode ?? 'weekdays';
          const patchRule = (fn: (r: VoiceScheduleRule) => void) =>
            updateConfig(d => {
              const target = d.schedules.find(s => s.id === rule.id);
              if (target) fn(target);
            });
          const mergedOutputs =
            rule.audioOutputName && !outputOptions.some(o => o[0] === rule.audioOutputName)
              ? [...outputOptions, [rule.audioOutputName, `${rule.audioOutputName}（已保存）`] as const]
              : outputOptions;

          return (
            <div key={rule.id} className="l-set-group">
              <div className="l-set-lbl">
                <span>
                  {rule.name} · {String(rule.hour).padStart(2, '0')}:{String(rule.minute).padStart(2, '0')}
                </span>
                <span className="r">{rule.enabled ? '已启用' : '已暂停'}</span>
              </div>
              <div className="l-set-card">
                <div className="l-set-row">
                  <input
                    className="l-input"
                    style={{ maxWidth: 220 }}
                    value={rule.name}
                    onChange={e => patchRule(r => (r.name = e.target.value))}
                  />
                  <div className="l-row" style={{ marginLeft: 'auto' }}>
                    {!isReviewInvite && (
                      <button
                        type="button"
                        className="l-btn small"
                        disabled={busyKey === `pre-${rule.id}`}
                        onClick={async () => {
                          setBusyKey(`pre-${rule.id}`);
                          try {
                            const res = await window.desktop.voicePrewarmSchedule(rule.id);
                            setNotice(res.error ? { err: true, text: res.error } : { text: `已完成「${rule.name}」后台预热。` });
                          } finally {
                            setBusyKey(null);
                          }
                        }}
                      >
                        <span>{busyKey === `pre-${rule.id}` ? '预热中…' : '预热'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="l-btn small"
                      onClick={() => void window.desktop.voiceTriggerSchedule(rule.id)}
                    >
                      <Play size={12} />
                      <span>{isReviewInvite ? '立即测试' : '立即试播'}</span>
                    </button>
                    <Switch
                      label={`启用 ${rule.name}`}
                      value={rule.enabled}
                      change={() => patchRule(r => (r.enabled = !r.enabled))}
                    />
                    <button
                      type="button"
                      className="l-ghost small"
                      aria-label="删除定时规则"
                      onClick={() => updateConfig(d => (d.schedules = d.schedules.filter(s => s.id !== rule.id)))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {isReviewInvite && (
                  <div className="l-set-row">
                    <div className="l-set-row-main">
                      <div className="l-set-row-sub">
                        晚间复盘邀约（仅在当日复盘已落库且未完成语音复盘时轻声询问）
                      </div>
                    </div>
                    <span className="vs-badge warn">复盘邀约</span>
                  </div>
                )}

                <div className="l-set-row col">
                  <div className="l-grid-equal">
                    <div className="l-row">
                      <span className="l-set-row-sub">时间</span>
                      <input
                        type="number"
                        min={0}
                        max={23}
                        className="l-input mono"
                        style={{ width: 64 }}
                        value={rule.hour}
                        onChange={e => patchRule(r => (r.hour = Math.max(0, Math.min(23, Number(e.target.value) || 0))))}
                      />
                      <span>:</span>
                      <input
                        type="number"
                        min={0}
                        max={59}
                        className="l-input mono"
                        style={{ width: 64 }}
                        value={rule.minute}
                        onChange={e => patchRule(r => (r.minute = Math.max(0, Math.min(59, Number(e.target.value) || 0))))}
                      />
                    </div>
                    <div className="vs-pills">
                      {SCHEDULE_CALENDAR_MODES.map(([mode, label]) => {
                        const on = calendarMode === mode;
                        return (
                          <button
                            key={mode}
                            type="button"
                            className={`vs-pill ${on ? 'on' : ''}`}
                            onClick={() =>
                              patchRule(r => {
                                r.calendarMode = mode;
                                if (mode === 'cn_workday' && !r.daysOfWeek.length) r.daysOfWeek = [1, 2, 3, 4, 5];
                                else if (mode === 'cn_offday' && !r.daysOfWeek.length) r.daysOfWeek = [0, 6];
                              })
                            }
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  {calendarMode !== 'weekdays' && (
                    <div className="l-set-row-sub">按中国法定节假日与调休自动判断（离线缺日历时按下方星期兜底）</div>
                  )}
                  <div className="vs-pills">
                    {WEEKDAYS.map(w => {
                      const on = rule.daysOfWeek.includes(w.day);
                      return (
                        <button
                          key={w.day}
                          type="button"
                          className={`vs-pill vs-weekday ${on ? 'on' : ''}`}
                          onClick={() =>
                            patchRule(r => {
                              r.daysOfWeek = on ? r.daysOfWeek.filter(d => d !== w.day) : [...r.daysOfWeek, w.day];
                            })
                          }
                        >
                          {w.label}
                        </button>
                      );
                    })}
                  </div>

                  {isReviewInvite ? (
                    <div className="l-grid-equal">
                      <SelectBox
                        compact
                        label="目标输出音箱"
                        value={rule.audioOutputName}
                        options={mergedOutputs}
                        onChange={v => patchRule(r => (r.audioOutputName = v))}
                      />
                      <div className="l-row">
                        <span className="l-set-row-sub">音量 (0–100)</span>
                        <input
                          type="number"
                          min={-1}
                          max={100}
                          className="l-input mono"
                          style={{ width: 76 }}
                          value={rule.targetVolume}
                          onChange={e => patchRule(r => (r.targetVolume = Number(e.target.value)))}
                        />
                        <span className="l-set-row-sub">宽限(分)</span>
                        <input
                          type="number"
                          min={0}
                          max={120}
                          className="l-input mono"
                          style={{ width: 64 }}
                          value={rule.graceMinutes}
                          onChange={e => patchRule(r => (r.graceMinutes = Math.max(0, Number(e.target.value) || 0)))}
                        />
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="l-grid-equal">
                        <SelectBox
                          compact
                          label="播报大脑通道"
                          value={rule.brainChannel}
                          options={SCHEDULE_BRAIN_OPTIONS}
                          onChange={v => patchRule(r => (r.brainChannel = v))}
                        />
                        <SelectBox
                          compact
                          label="目标输出音箱"
                          value={rule.audioOutputName}
                          options={mergedOutputs}
                          onChange={v => patchRule(r => (r.audioOutputName = v))}
                        />
                      </div>

                      <div className="l-grid-equal">
                        <div className="l-row">
                          <span className="l-set-row-sub">音量 (0–100)</span>
                          <input
                            type="number"
                            min={-1}
                            max={100}
                            className="l-input mono"
                            style={{ width: 76 }}
                            value={rule.targetVolume}
                            onChange={e => patchRule(r => (r.targetVolume = Number(e.target.value)))}
                          />
                          <span className="l-set-row-sub">预热(分)</span>
                          <input
                            type="number"
                            min={0}
                            max={60}
                            className="l-input mono"
                            style={{ width: 64 }}
                            value={rule.prewarmMinutes}
                            onChange={e => patchRule(r => (r.prewarmMinutes = Math.max(0, Number(e.target.value) || 0)))}
                          />
                        </div>
                        <input
                          className="l-input mono"
                          value={rule.externalGreetingSlot}
                          placeholder="外部预写问候槽位（如 morning / bedtime）"
                          onChange={e => patchRule(r => (r.externalGreetingSlot = e.target.value))}
                        />
                      </div>

                      <textarea
                        className="vs-textarea"
                        value={rule.promptTemplate}
                        onChange={e => patchRule(r => (r.promptTemplate = e.target.value))}
                      />
                    </>
                  )}
                </div>
                {!isReviewInvite && <ScheduleSounds rule={rule} catalog={sounds} playing={snap.playingSound} patch={patchRule} />}
              </div>
            </div>
          );
        })}

        <button
          type="button"
          className="l-add"
          onClick={() =>
            updateConfig(d => {
              d.schedules.push({
                id: `schedule-${Date.now()}`,
                name: '周末晚起叫醒',
                enabled: true,
                daysOfWeek: [0, 6],
                calendarMode: 'cn_offday',
                hour: 9,
                minute: 30,
                prewarmMinutes: 5,
                graceMinutes: 20,
                brainChannel: 'auto',
                externalGreetingSlot: '',
                promptTemplate: '现在是 {{time}}，周末可以慢慢醒来。用轻松温柔的口语叫 {{userName}} 起床并聊两句新鲜事。',
                includeNews: true,
                audioOutputName: '',
                bluetoothTarget: '',
                fallbackOutputName: '',
                connectTimeoutSeconds: 7,
                targetVolume: 50,
                listenAfterSpeak: true,
                retryOnNoReplyMinutes: 0
              });
            })
          }
        >
          <Plus size={14} />
          <span>新增定时播报规则</span>
        </button>
      </SubPane>

      {/* 4. 人设与记忆 */}
      <SubPane scope="voice" id="persona" active={sub === 'persona'}>
        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>称呼与人设</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row col">
              <div className="l-grid-equal">
                <input
                  className="l-input"
                  value={config.personaName}
                  onChange={e => updateConfig(d => (d.personaName = e.target.value))}
                  placeholder="助手名字"
                />
                <input
                  className="l-input"
                  value={config.userName}
                  onChange={e => updateConfig(d => (d.userName = e.target.value))}
                  placeholder="对你的称呼"
                />
              </div>
              <textarea
                className="vs-textarea"
                style={{ minHeight: 140 }}
                value={personaDraft}
                onChange={e => setPersonaDraft(e.target.value)}
              />
              <div className="l-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="l-btn small"
                  onClick={async () => {
                    await window.desktop.voiceSavePersona(personaDraft);
                    setNotice({ text: '人设已保存。' });
                  }}
                >
                  <Save size={13} />
                  <span>保存人设</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>长期记忆（{snap.memory.facts.length} 条）</span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row">
              <input
                className="l-input"
                style={{ flex: 1 }}
                value={newFact}
                onChange={e => setNewFact(e.target.value)}
                placeholder="手动添加一条希望助手记住的事实或习惯…"
              />
              <button
                type="button"
                className="l-btn small"
                disabled={!newFact.trim()}
                onClick={async () => {
                  const mem = await window.desktop.voiceAddFact(newFact.trim());
                  setSnap(prev => (prev ? { ...prev, memory: mem } : prev));
                  setNewFact('');
                }}
              >
                <Plus size={13} />
                <span>添加</span>
              </button>
            </div>
            {snap.memory.facts.map((fact, idx) => (
              <div key={`${idx}-${fact.slice(0, 10)}`} className="l-set-row">
                <div className="l-set-row-main">
                  <div className="l-set-row-name">{fact}</div>
                </div>
                <button
                  type="button"
                  className="l-ghost small"
                  aria-label="删除记忆"
                  onClick={async () => {
                    const mem = await window.desktop.voiceRemoveFact(idx);
                    setSnap(prev => (prev ? { ...prev, memory: mem } : prev));
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        </div>
      </SubPane>

      {/* 5. 复盘与记录 */}
      <SubPane scope="voice" id="history" active={sub === 'history'}>
        <div className="vs-quick-bar">
          <div className="vs-quick-actions">
            <button
              type="button"
              className="l-btn primary small"
              disabled={busyKey !== null}
              onClick={() => void startReview('daily')}
            >
              <span>{busyKey === 'review-daily' ? '准备中…' : '语音过今日复盘'}</span>
            </button>
            <button
              type="button"
              className="l-btn small"
              disabled={busyKey !== null}
              onClick={() => void startReview('weekly')}
            >
              <span>{busyKey === 'review-weekly' ? '准备中…' : '语音过本周复盘'}</span>
            </button>
            <button
              type="button"
              className="l-btn small"
              disabled={busyKey !== null}
              onClick={() => void window.desktop.voiceStartTalk(defaultLanguage)}
            >
              <Mic size={13} />
              <span>{defaultLanguage === 'en' ? '英语开口聊' : '立即开口聊'}</span>
            </button>
          </div>
          <span className="vs-quick-hint">
            {defaultLanguage === 'en' ? '英语模式 · 停顿 2.5s · 结束后出润色卡' : '中文模式 · 停顿 1.8s · 结束后确认写入复盘'}
          </span>
        </div>

        {history.length === 0 ? (
          <div className="vs-empty-state">暂无复盘或英语对话记录；点上方按钮即可开始。</div>
        ) : (
          <div className="vs-hist-list">
            {history.map(record => {
              const turnCount = Math.ceil(record.turns.length / 2);
              const timeStr = formatRecordTime(record.endedAt || record.startedAt);
              const expanded = Boolean(expandedTranscripts[record.id]);
              const confirmingDelete = confirmDeleteId === record.id;
              const polish = record.englishPolish;
              const retrying = busyKey === `polish-${record.id}`;

              return (
                <article key={record.id} className="vs-hist-card">
                  <div className="vs-hist-meta">
                    <strong className="vs-hist-title">{formatRecordTitle(record)}</strong>
                    <span className={`vs-badge ${record.language === 'en' ? 'en' : ''}`}>
                      {record.language === 'en' ? 'EN' : '中'}
                    </span>
                    {record.savedToReview ? (
                      <span className="vs-badge ok">已写入复盘补充</span>
                    ) : (
                      <span className="vs-badge">未写入</span>
                    )}
                    <span className="vs-hist-time">
                      {timeStr ? `${timeStr} · ` : ''}
                      {turnCount} 轮
                    </span>
                    {confirmingDelete ? (
                      <button
                        type="button"
                        className="l-btn small danger-solid"
                        aria-label="确认删除对话记录"
                        onBlur={() => setConfirmDeleteId(prev => (prev === record.id ? null : prev))}
                        onClick={async () => {
                          setConfirmDeleteId(null);
                          const nextHistory = await window.desktop.voiceDeleteHistory(record.id);
                          setSnap(prev => (prev ? { ...prev, history: nextHistory } : prev));
                        }}
                      >
                        确认删除
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="l-ghost small"
                        aria-label="删除对话记录"
                        onClick={() => setConfirmDeleteId(record.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>

                  {record.savedBullets.length > 0 && (
                    <div className="vs-summary-box">
                      <div className="vs-box-title">已追加至 Nook「## 语音复盘补充」</div>
                      <ul>
                        {record.savedBullets.map((bullet, idx) => (
                          <li key={idx}>{bullet}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {record.language === 'en' && (
                    <div className="vs-polish-section">
                      <div className="vs-box-title">英语表达润色（本地保留 · 不混入中文复盘）</div>
                      {polish?.status === 'ready' && polish.items.length > 0 ? (
                        <div className="vs-polish-list">
                          {polish.items.map((item, idx) => (
                            <div key={idx} className="vs-polish-item">
                              <div className="vs-polish-orig">{item.original}</div>
                              <div className="vs-polish-better">{item.better}</div>
                              <div className="vs-polish-why">{item.reason}</div>
                            </div>
                          ))}
                        </div>
                      ) : polish?.status === 'pending' ? (
                        <div className="vs-polish-state">
                          <Loader2 size={13} className="l-spin" />
                          <span>正在用模型接口整理 2～3 条地道表达建议…</span>
                        </div>
                      ) : polish?.status === 'error' ? (
                        <div className="vs-polish-state err">
                          <CircleAlert size={13} />
                          <span className="vs-polish-err-text">{polish.error || '润色生成失败，原文已保存'}</span>
                          <button
                            type="button"
                            className="l-btn small"
                            disabled={retrying}
                            onClick={async () => {
                              setBusyKey(`polish-${record.id}`);
                              setNotice(null);
                              try {
                                const res = await window.desktop.voiceRetryEnglishPolish(record.id);
                                if (res.error) setNotice({ err: true, text: res.error });
                              } finally {
                                setBusyKey(null);
                              }
                            }}
                          >
                            {retrying ? '重试中…' : '重试'}
                          </button>
                        </div>
                      ) : (
                        <div className="vs-polish-state">
                          <span>本次英文表达已很自然，暂无润色建议。</span>
                        </div>
                      )}
                    </div>
                  )}

                  {record.turns.length > 0 && (
                    <div className="vs-transcript-wrap">
                      <button
                        type="button"
                        className="vs-transcript-toggle"
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandedTranscripts(prev => ({
                            ...prev,
                            [record.id]: !prev[record.id]
                          }))
                        }
                      >
                        <span>完整对话记录（{turnCount} 轮）</span>
                        <span className="vs-transcript-action">
                          <span>{expanded ? '收起原文' : '展开原文'}</span>
                          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </span>
                      </button>
                      {expanded && (
                        <div className="vs-transcript-body">
                          {record.turns.map((turn, idx) => (
                            <div key={idx} className={`vs-turn ${turn.role}`}>
                              <span className="vs-turn-role">
                                {turn.role === 'user' ? '我' : config.personaName || '小伴'}
                              </span>
                              <span className="vs-turn-text">{turn.text}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </SubPane>

      {/* 6. 外部数据 */}
      <SubPane scope="voice" id="sources" active={sub === 'sources'}>
        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>代理、新闻与外部记忆插件</span>
            <span className="r">
              {snap.newsSnapshot?.headlines.length ? `已缓存 ${snap.newsSnapshot.headlines.length} 条新闻` : ''}
            </span>
          </div>
          <div className="l-set-card">
            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">网络代理地址（可选）</div>
                <div className="l-set-row-sub">作用于云端发声与新闻聚合，留空跟随系统</div>
              </div>
              <input
                className="l-input mono"
                style={{ width: 220 }}
                value={config.proxyUrl}
                onChange={e => updateConfig(d => (d.proxyUrl = e.target.value))}
                placeholder="http://127.0.0.1:7897"
              />
            </div>

            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">启用实时新闻聚合</div>
                <div className="l-set-row-sub">早安播报时自然串联一两条科技与宏观头条</div>
              </div>
              <Switch
                label="启用新闻聚合"
                value={config.sources.newsEnabled}
                change={() => updateConfig(d => (d.sources.newsEnabled = !d.sources.newsEnabled))}
              />
            </div>

            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">启用外部复盘/记忆数据源（可选）</div>
                <div className="l-set-row-sub">兼容 Personal Review / Nook 协议或通用 JSON 接口</div>
              </div>
              <Switch
                label="启用外部数据源"
                value={config.sources.external.enabled}
                change={() => updateConfig(d => (d.sources.external.enabled = !d.sources.external.enabled))}
              />
            </div>

            <div className="l-set-row col">
              <div className="l-grid-equal">
                <SelectBox
                  compact
                  label="外部源协议"
                  value={config.sources.external.kind}
                  options={[
                    ['personal_review', 'Personal Review / Nook 复盘协议'],
                    ['generic_json', '通用 JSON 接口']
                  ]}
                  onChange={v => updateConfig(d => (d.sources.external.kind = v))}
                />
                <input
                  className="l-input mono"
                  value={config.sources.external.baseUrl}
                  onChange={e => updateConfig(d => (d.sources.external.baseUrl = e.target.value))}
                  placeholder="http://127.0.0.1:18191"
                />
              </div>
              <div className="l-row" style={{ justifyContent: 'space-between' }}>
                <span className="l-set-row-sub">优先复用外部源已预写好的早晚问候台词</span>
                <Switch
                  label="复用预写问候"
                  value={config.sources.external.usePrewrittenGreetings}
                  change={() =>
                    updateConfig(d => (d.sources.external.usePrewrittenGreetings = !d.sources.external.usePrewrittenGreetings))
                  }
                />
              </div>
            </div>

            <SecretRow
              label="外部数据源访问令牌"
              secretKey="externalSourceToken"
              status={snap.secretStatus.externalSourceToken}
              onSaved={secretStatus => setSnap(prev => (prev ? { ...prev, secretStatus } : prev))}
            />

            <div className="l-set-row">
              <div className="l-set-row-main">
                <div className="l-set-row-name">立即同步新闻与外部数据</div>
              </div>
              <button
                type="button"
                className="l-btn small"
                disabled={busyKey === 'sync'}
                onClick={async () => {
                  setBusyKey('sync');
                  try {
                    await window.desktop.voiceRefreshSources();
                    setNotice({ text: '已完成新闻与外部数据源同步。' });
                  } finally {
                    setBusyKey(null);
                  }
                }}
              >
                <RefreshCw size={13} />
                <span>{busyKey === 'sync' ? '同步中…' : '立即同步'}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="l-set-group">
          <div className="l-set-lbl">
            <span>最近运行日志</span>
          </div>
          <div className="vs-log">{snap.recentLogs.length ? snap.recentLogs.slice(-24).join('\n') : '暂无运行日志。'}</div>
        </div>
      </SubPane>
    </>
  );
}
