import { contextBridge, ipcRenderer } from 'electron';
import type {
  VoiceCapsuleAPI,
  VoicePlayChunkPayload,
  VoiceShellState,
  VoiceStartListenPayload
} from '../shared/voice';
import { on } from './bridge';

const api: VoiceCapsuleAPI = {
  getShell: () => ipcRenderer.invoke('voice:shell'),
  triggerTalk: () => ipcRenderer.invoke('voice:trigger-talk'),
  toggleSessionLanguage: () => ipcRenderer.invoke('voice:toggle-session-language'),
  cancel: () => ipcRenderer.invoke('voice:cancel'),
  skipReviewTopic: () => ipcRenderer.invoke('voice:skip-review-topic'),
  finishReviewNow: () => ipcRenderer.invoke('voice:finish-review-now'),
  acceptReviewInvite: lang => ipcRenderer.invoke('voice:accept-review-invite', lang),
  confirmSaveReviewNote: () => ipcRenderer.invoke('voice:confirm-save-review-note'),
  dismissSaveReviewNote: () => ipcRenderer.invoke('voice:dismiss-save-review-note'),
  continueReviewFromConfirm: () => ipcRenderer.invoke('voice:continue-review-from-confirm'),
  snooze: minutes => ipcRenderer.invoke('voice:snooze', minutes),
  attachClipboardImage: () => ipcRenderer.invoke('voice:attach-clipboard'),
  captureAreaForVoice: () => ipcRenderer.invoke('voice:capture-area'),
  clearAttachment: () => ipcRenderer.invoke('voice:clear-attachment'),
  openRecordingPanel: () => ipcRenderer.invoke('voice:open-recording'),
  openVoiceSettings: () => ipcRenderer.invoke('voice:open-settings'),
  sendRecordedAudio: (requestId, wavBase64) => ipcRenderer.send('voice:capsule:recorded', requestId, wavBase64),
  sendAudioLevel: (phase, level, heardSpeech) => ipcRenderer.send('voice:capsule:level', phase, level, heardSpeech),
  sendPlaybackChunkDone: chunkId => ipcRenderer.send('voice:capsule:chunk-done', chunkId),
  sendPlaybackQueueEmpty: () => ipcRenderer.send('voice:capsule:queue-empty'),
  onShellState: cb => on<VoiceShellState>('voice:shell-state', cb),
  onStartListen: cb => on<VoiceStartListenPayload>('voice:start-listen', cb),
  onStopListen: cb => on<boolean>('voice:stop-listen', cb),
  onSound: cb => on('voice:sound', cb),
  soundEnded: (token, error) => ipcRenderer.send('voice:sound-ended', token, error),
  onPlayChunk: cb => on<VoicePlayChunkPayload>('voice:play-chunk', cb),
  onStopPlayback: cb => {
    const listener = () => cb();
    ipcRenderer.on('voice:stop-playback', listener);
    return () => ipcRenderer.removeListener('voice:stop-playback', listener);
  }
};

contextBridge.exposeInMainWorld('voiceCapsule', api);
