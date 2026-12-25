import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, CircleAlert, Copy, FolderOpen, KeyRound, Laptop, QrCode, RefreshCw, Smartphone, Wifi } from './icons';
import type { LanSyncPreferences, LanSyncResult, LanSyncSnapshot } from '../shared/lan-sync';
import { collapse, Segmented } from './motion';
import { Switch } from './Switch';

type NotifyFn = (status: { ok?: boolean; error?: string }) => void;

const RECENT_LIMIT_PRESETS = [20, 30, 50] as const;

function formatPairingCode(code: string): string {
  const digits = code.replace(/\s+/g, '');
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : code;
}

function shortFingerprint(fp: string): string {
  return fp.split(':').slice(0, 6).join(':');
}

export function LanSyncSettings({ notify }: { notify: NotifyFn }) {
  const [snapshot, setSnapshot] = useState<LanSyncSnapshot | null>(null);
  const [deviceName, setDeviceName] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncedNameRef = useRef('');

  useEffect(() => {
    let active = true;
    const apply = (next: LanSyncSnapshot) => {
      if (!active) return;
      setSnapshot(next);
      if (next.prefs.deviceName !== syncedNameRef.current) {
        syncedNameRef.current = next.prefs.deviceName;
        setDeviceName(next.prefs.deviceName);
      }
      setConfirmRemoveId(prev => (prev && next.trustedPeers.some(p => p.deviceId === prev) ? prev : null));
    };
    const stop = window.desktop.onLanSync(apply);
    void window.desktop.lanSyncSnapshot().then(apply, reason => {
      if (active) setActionError(String(reason));
    });
    return () => {
      active = false;
      if (copyTimer.current) clearTimeout(copyTimer.current);
      stop();
    };
  }, []);

  async function run(task: () => Promise<LanSyncResult>, onOk?: () => void) {
    setBusy(true);
    setActionError('');
    try {
      const res = await task();
      setSnapshot(res.snapshot);
      if (res.snapshot.prefs.deviceName !== syncedNameRef.current) {
        syncedNameRef.current = res.snapshot.prefs.deviceName;
        setDeviceName(res.snapshot.prefs.deviceName);
      }
      if (res.error) {
        setActionError(res.error);
        notify({ error: res.error });
      } else {
        notify({ ok: true });
        onOk?.();
      }
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setActionError(msg);
      notify({ error: msg });
    } finally {
      setBusy(false);
    }
  }

  function savePrefs(patch: Partial<LanSyncPreferences>) {
    return run(() => window.desktop.lanSyncSavePrefs(patch));
  }

  function commitDeviceName() {
    if (!snapshot) return;
    const trimmed = deviceName.trim();
    if (!trimmed) {
      setDeviceName(snapshot.prefs.deviceName);
      return;
    }
    if (trimmed === snapshot.prefs.deviceName) return;
    void savePrefs({ deviceName: trimmed });
  }

  async function chooseReceiveDirectory() {
    const choice = await window.desktop.choosePath('directory');
    if (choice?.path) void savePrefs({ receiveDirectory: choice.path });
  }

  async function copyMobileUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedUrl(false), 1600);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setActionError(msg);
      notify({ error: msg });
    }
  }

  if (!snapshot) {
    return (
      <div className="l-set-group">
        <div className="l-set-lbl">
          <span>局域网跨设备互通</span>
        </div>
        <div className="l-set-card">
          <div className="l-set-row">
            <span className="l-set-row-sub">正在读取局域网互通状态…</span>
          </div>
        </div>
      </div>
    );
  }

  const { prefs, trustedPeers, discoveredPeers, activePairing, mobileWeb, listeningPort, fingerprintShort, lastError } = snapshot;
  const trustedIds = new Set(trustedPeers.map(peer => peer.deviceId));
  const nearbyPeers = discoveredPeers.filter(peer => !trustedIds.has(peer.deviceId));
  const onlineCount = trustedPeers.filter(peer => peer.connected).length;
  const visibleError = actionError || lastError;
  const recentLimitChoices = (
    RECENT_LIMIT_PRESETS.includes(prefs.recentLimit as (typeof RECENT_LIMIT_PRESETS)[number])
      ? [...RECENT_LIMIT_PRESETS]
      : [...RECENT_LIMIT_PRESETS, prefs.recentLimit].sort((a, b) => a - b)
  ).map(n => [String(n), `${n} 条`] as const);
  const qrDataUrl =
    mobileWeb.enabled && mobileWeb.qrSvg && mobileWeb.url
      ? `data:image/svg+xml;utf8,${encodeURIComponent(mobileWeb.qrSvg)}`
      : null;

  return (
    <>
      {/* 1. 总开关与本机身份卡 */}
      <div className="l-set-group">
        <div className="l-set-lbl">
          <span>局域网跨设备互通</span>
          <span className="r">
            {prefs.enabled
              ? onlineCount > 0
                ? `${onlineCount} 台设备已连接`
                : listeningPort
                  ? `监听中 :${listeningPort}`
                  : '已开启'
              : '未开启'}
          </span>
        </div>
        <div className="l-set-card">
          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">局域网跨设备互通</div>
              <div className="l-set-row-sub">同局域网内端到端加密同步剪贴板、便签、预设与一键投送，不经过云端</div>
            </div>
            <Switch
              label="局域网跨设备互通"
              value={prefs.enabled}
              disabled={busy}
              change={() => void savePrefs({ enabled: !prefs.enabled })}
            />
          </div>

          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">本机设备名称</div>
              <div className="l-set-row-sub">供附近设备识别并在剪贴板来源标识中展示</div>
            </div>
            <div className="l-lan-inline-form">
              <input
                aria-label="本机设备名称"
                className="l-input l-lan-name-in"
                value={deviceName}
                disabled={busy}
                maxLength={60}
                onChange={e => setDeviceName(e.target.value)}
                onBlur={commitDeviceName}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitDeviceName();
                  }
                }}
              />
              <button
                type="button"
                className="l-btn small"
                disabled={busy || !deviceName.trim() || deviceName.trim() === prefs.deviceName}
                onClick={commitDeviceName}
              >
                保存
              </button>
            </div>
          </div>

          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">本机身份</div>
              <div className="l-set-row-sub">TLS 双向证书绑定，仅已配对指纹可通信</div>
            </div>
            <div className="l-lan-id-chips">
              <span className="l-chip mono" title="本机监听端口">
                {listeningPort ? `端口 ${listeningPort}` : '未监听'}
              </span>
              <span className="l-chip mono" title={`证书指纹 ${fingerprintShort}`}>
                <KeyRound size={11} />
                <span>{fingerprintShort}</span>
              </span>
            </div>
          </div>

          {visibleError && (
            <div className="l-set-row">
              <div className="l-lan-error" role="alert">
                <CircleAlert size={14} />
                <span>{visibleError}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 2. 6 位配对码卡片 */}
      <AnimatePresence initial={false}>
        {activePairing && (
          <motion.div key={activePairing.sessionId} className="l-set-group l-collapse" {...collapse}>
            <div className="l-set-lbl">
              <span>设备配对确认</span>
            </div>
            <div className="l-set-card l-lan-pairing">
              <div className="l-set-row col">
                <div className="l-lan-pair-head">
                  <div className="l-set-row-main">
                    <div className="l-set-row-name">
                      {activePairing.direction === 'incoming'
                        ? `${activePairing.peerDeviceName} 请求配对`
                        : `正在与 ${activePairing.peerDeviceName} 配对`}
                    </div>
                    <div className="l-set-row-sub">
                      {activePairing.direction === 'incoming'
                        ? '请核对两台电脑上的 6 位配对码一致后确认'
                        : `等待 ${activePairing.peerDeviceName} 确认配对，请在对端核对以下 6 位配对码`}
                    </div>
                  </div>
                </div>
                <div className="l-lan-pair-body">
                  <div className="l-lan-code mono" aria-label="6 位配对码">
                    {formatPairingCode(activePairing.code)}
                  </div>
                  <div className="l-row">
                    {activePairing.direction === 'incoming' ? (
                      <>
                        <button
                          type="button"
                          className="l-btn primary small"
                          disabled={busy}
                          onClick={() => void run(() => window.desktop.lanSyncRespondPairing(activePairing.sessionId, true))}
                        >
                          <Check size={13} />
                          <span>确认配对</span>
                        </button>
                        <button
                          type="button"
                          className="l-btn small"
                          disabled={busy}
                          onClick={() => void run(() => window.desktop.lanSyncRespondPairing(activePairing.sessionId, false))}
                        >
                          拒绝
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="l-btn small"
                        disabled={busy}
                        onClick={() => void run(() => window.desktop.lanSyncRespondPairing(activePairing.sessionId, false))}
                      >
                        取消配对
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 3. 设备管理卡 */}
      <div className="l-set-group">
        <div className="l-set-lbl">
          <span>设备管理</span>
          <span className="r">已配对 {trustedPeers.length} 台</span>
        </div>
        <div className="l-set-card">
          <div className="l-lan-subhead">已配对设备</div>
          {trustedPeers.length > 0 ? (
            trustedPeers.map(peer => {
              const armed = confirmRemoveId === peer.deviceId;
              return (
                <div key={peer.deviceId} className="l-set-row">
                  <span className="l-lan-peer-ic">
                    <Laptop size={15} />
                  </span>
                  <div className="l-set-row-main">
                    <div className="l-set-row-name">
                      <span className="trunc">{peer.deviceName}</span>
                      <span className={'l-chip' + (peer.connected ? ' olive' : ' faint')}>
                        <span className={'l-dot' + (peer.connected ? ' olive' : ' faint')} />
                        <span>{peer.connected ? '已连接' : '离线'}</span>
                      </span>
                    </div>
                    <div className="l-set-row-sub mono trunc" title={`${peer.fingerprint}${peer.address ? ` · ${peer.address}` : ''}`}>
                      {shortFingerprint(peer.fingerprint)}
                      {peer.address ? ` · ${peer.address}` : ''}
                    </div>
                  </div>
                  <div className="l-row">
                    {armed && (
                      <button
                        type="button"
                        className="l-ghost small"
                        disabled={busy}
                        onClick={() => setConfirmRemoveId(null)}
                      >
                        取消
                      </button>
                    )}
                    <button
                      type="button"
                      className={armed ? 'l-btn small danger-solid' : 'l-btn small danger'}
                      disabled={busy}
                      onClick={() => {
                        if (armed) {
                          setConfirmRemoveId(null);
                          void run(() => window.desktop.lanSyncRemovePeer(peer.deviceId));
                        } else {
                          setConfirmRemoveId(peer.deviceId);
                        }
                      }}
                    >
                      {armed ? '确认移除' : '移除'}
                    </button>
                  </div>
                </div>
              );
            })
          ) : (
            <div className="l-set-row">
              <span className="l-set-row-sub">尚未配对其他电脑；可在下方选择附近设备或输入地址直连。</span>
            </div>
          )}

          <div className="l-lan-subhead">附近发现的设备</div>
          {nearbyPeers.length > 0 ? (
            nearbyPeers.map(peer => (
              <div key={peer.deviceId} className="l-set-row">
                <span className="l-lan-peer-ic">
                  <Wifi size={15} />
                </span>
                <div className="l-set-row-main">
                  <div className="l-set-row-name trunc">{peer.deviceName}</div>
                  <div className="l-set-row-sub mono trunc">
                    {peer.host}:{peer.port}
                  </div>
                </div>
                <button
                  type="button"
                  className="l-btn small"
                  disabled={busy || !prefs.enabled}
                  onClick={() => void run(() => window.desktop.lanSyncStartPairing(peer.deviceId))}
                >
                  配对
                </button>
              </div>
            ))
          ) : (
            <div className="l-set-row">
              <span className="l-set-row-sub">
                {prefs.enabled
                  ? '暂未发现同局域网内其他待配对设备，可在下方手动输入地址连接。'
                  : '开启局域网跨设备互通后自动发现同网设备。'}
              </span>
            </div>
          )}

          <div className="l-set-row col">
            <div className="l-set-row-main">
              <div className="l-set-row-name">手动地址连接</div>
              <div className="l-set-row-sub">路由器隔离、跨子网或虚拟组网时可直接输入对方 IP 与端口发起配对或连接</div>
            </div>
            <div className="l-lan-addr-row">
              <input
                aria-label="对端局域网地址"
                className="l-input mono"
                placeholder="192.168.1.20:51234"
                value={address}
                disabled={busy || !prefs.enabled}
                onChange={e => setAddress(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && address.trim() && prefs.enabled && !busy) {
                    e.preventDefault();
                    void run(() => window.desktop.lanSyncConnectAddress(address.trim()), () => setAddress(''));
                  }
                }}
              />
              <button
                type="button"
                className="l-btn small"
                disabled={busy || !prefs.enabled || !address.trim()}
                onClick={() => void run(() => window.desktop.lanSyncConnectAddress(address.trim()), () => setAddress(''))}
              >
                连接
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 4. 同步内容与接收方式卡 */}
      <div className="l-set-group">
        <div className="l-set-lbl">
          <span>同步内容与接收方式</span>
        </div>
        <div className="l-set-card">
          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">收到新复制时自动写入系统剪贴板</div>
              <div className="l-set-row-sub">开启后对端复制完本机可直接 ⌘V 粘贴；关闭后仅进入 ⌥V 剪贴板列表</div>
            </div>
            <Switch
              label="收到新复制时自动写入系统剪贴板"
              value={prefs.autoWriteClipboard}
              disabled={busy}
              change={() => void savePrefs({ autoWriteClipboard: !prefs.autoWriteClipboard })}
            />
          </div>

          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">剪贴板最近记录与收藏夹</div>
              <div className="l-set-row-sub">断线重连后自动补齐最近记录与收藏变更，不覆盖当前系统剪贴板</div>
            </div>
            <Switch
              label="剪贴板最近记录与收藏夹"
              value={prefs.syncClipboard}
              disabled={busy}
              change={() => void savePrefs({ syncClipboard: !prefs.syncClipboard })}
            />
          </div>

          <AnimatePresence initial={false}>
            {prefs.syncClipboard && (
              <motion.div key="lan-recent-limit" className="l-set-collapse" {...collapse}>
                <div className="l-set-row">
                  <div className="l-set-row-main">
                    <div className="l-set-row-name">最近同步条数</div>
                    <div className="l-set-row-sub">重连补齐及手机扫码页可见的最近剪贴板条目上限</div>
                  </div>
                  <Segmented
                    label="最近同步条数"
                    value={String(prefs.recentLimit)}
                    options={recentLimitChoices}
                    onChange={v => {
                      const next = Number(v);
                      if (Number.isInteger(next) && next !== prefs.recentLimit) void savePrefs({ recentLimit: next });
                    }}
                  />
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">随手记便签（⌥N）自动同步</div>
              <div className="l-set-row-sub">同步便签 Markdown 与插图；双端离线同时修改时自动保留冲突副本</div>
            </div>
            <Switch
              label="随手记便签自动同步"
              value={prefs.syncNotes}
              disabled={busy}
              change={() => void savePrefs({ syncNotes: !prefs.syncNotes })}
            />
          </div>

          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">AI 预设与偏好自动同步</div>
              <div className="l-set-row-sub">仅两端均开启时同步；不含本机密钥、字体和本地目录</div>
            </div>
            <Switch
              label="AI 预设与偏好自动同步"
              value={prefs.syncPresets}
              disabled={busy}
              change={() => void savePrefs({ syncPresets: !prefs.syncPresets })}
            />
          </div>

          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">接收文件保存目录</div>
              <div className="l-set-row-sub mono trunc" title={prefs.receiveDirectory}>
                {prefs.receiveDirectory}
              </div>
            </div>
            <button type="button" className="l-btn small" disabled={busy} onClick={() => void chooseReceiveDirectory()}>
              <FolderOpen size={13} />
              <span>更改…</span>
            </button>
          </div>
        </div>
      </div>

      {/* 5. 手机同网扫码临时互传卡 */}
      <div className="l-set-group">
        <div className="l-set-lbl">
          <span>手机同网扫码临时互传</span>
        </div>
        <div className="l-set-card">
          <div className="l-set-row">
            <div className="l-set-row-main">
              <div className="l-set-row-name">
                <Smartphone size={14} />
                <span>手机同网扫码互传</span>
              </div>
              <div className="l-set-row-sub">
                仅建议在可信局域网临时开启；同网手机扫码可查看最近剪贴板并互传文字与图片
              </div>
            </div>
            <Switch
              label="手机同网扫码互传"
              value={prefs.mobileWebEnabled}
              disabled={busy}
              change={() => void savePrefs({ mobileWebEnabled: !prefs.mobileWebEnabled })}
            />
          </div>

          {prefs.mobileWebEnabled && !prefs.enabled && (
            <div className="l-set-row">
              <span className="l-set-row-sub">开启上方「局域网跨设备互通」后生成临时扫码链接。</span>
            </div>
          )}

          <AnimatePresence initial={false}>
            {qrDataUrl && mobileWeb.url && (
              <motion.div key="lan-mobile-qr" className="l-set-collapse" {...collapse}>
                <div className="l-set-row l-lan-mobile">
                  <div className="l-lan-qr">
                    <img className="l-lan-qr-img" src={qrDataUrl} alt="手机扫码互传二维码" />
                  </div>
                  <div className="l-lan-mobile-info">
                    <div className="l-set-row-name">
                      <QrCode size={14} />
                      <span>同网手机扫码打开临时互传页</span>
                    </div>
                    <div className="l-lan-url mono" title={mobileWeb.url}>
                      {mobileWeb.url}
                    </div>
                    <div className="l-row">
                      <button
                        type="button"
                        className="l-btn small"
                        disabled={busy}
                        onClick={() => void copyMobileUrl(mobileWeb.url!)}
                      >
                        {copiedUrl ? <Check size={13} /> : <Copy size={13} />}
                        <span>{copiedUrl ? '已复制链接' : '复制链接'}</span>
                      </button>
                      <button
                        type="button"
                        className="l-btn small"
                        disabled={busy}
                        onClick={() => void run(() => window.desktop.lanSyncRefreshMobileToken())}
                      >
                        <RefreshCw size={13} />
                        <span>更换口令</span>
                      </button>
                    </div>
                    <div className="l-set-row-sub">关闭或更换口令后旧链接立即作废</div>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </>
  );
}
