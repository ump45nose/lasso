export interface LanPeerTarget {
  deviceId: string;
  deviceName: string;
}
export interface LanSyncPreferences {
  enabled: boolean;
  deviceName: string;
  recentLimit: number;
  autoWriteClipboard: boolean;
  syncClipboard: boolean;
  syncNotes: boolean;
  syncPresets: boolean;
  receiveDirectory: string;
  mobileWebEnabled: boolean;
}
export interface LanDiscoveredPeer extends LanPeerTarget {
  host: string;
  port: number;
  paired: boolean;
  connected: boolean;
  lastSeenAt: number;
}
export interface LanTrustedPeer extends LanPeerTarget {
  fingerprint: string;
  address?: string;
  pairedAt: number;
  lastConnectedAt?: number;
  connected: boolean;
}
export interface LanPairingSession {
  sessionId: string;
  peerDeviceId: string;
  peerDeviceName: string;
  code: string;
  direction: 'outgoing' | 'incoming';
  expiresAt: number;
}
export interface LanMobileWebState {
  enabled: boolean;
  url: string | null;
  qrSvg: string | null;
}
export interface LanSyncSnapshot {
  selfDeviceId: string;
  fingerprintShort: string;
  listeningPort: number | null;
  prefs: LanSyncPreferences;
  trustedPeers: LanTrustedPeer[];
  discoveredPeers: LanDiscoveredPeer[];
  activePairing: LanPairingSession | null;
  mobileWeb: LanMobileWebState;
  lastError: string | null;
}
export interface LanSyncResult {
  snapshot: LanSyncSnapshot;
  error: string | null;
}
