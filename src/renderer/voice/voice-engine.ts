import {
  computeSceneSoundAmplitude, computeSpeechNormalizationGain,
  type VoiceSoundCommand, type VoicePlayChunkPayload, type VoiceStartListenPayload
} from '../../shared/voice';

function encode16kMonoWav(chunks: Float32Array[], sourceSampleRate: number): string {
  const totalSamples = chunks.reduce((sum, c) => sum + c.length, 0);
  const merged = new Float32Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }

  const targetRate = 16000;
  const ratio = sourceSampleRate / targetRate;
  const outLength = Math.max(1, Math.floor(merged.length / ratio));
  const pcm = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIdx = Math.min(merged.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, merged[srcIdx]));
    pcm[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }

  const dataByteLen = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataByteLen);
  const view = new DataView(buffer);
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataByteLen, true);

  let bytePos = 44;
  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(bytePos, pcm[i], true);
    bytePos += 2;
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export interface LassoVoiceAudioEngineOptions {
  clockStallMs?: number;
  chunkTimeoutBaseMs?: number;
  chunkTimeoutPaddingMs?: number;
  resumeTimeoutMs?: number;
  getUserMediaTimeoutMs?: number;
}

export class LassoVoiceAudioEngine {
  private recCtx: AudioContext | null = null;
  private recStream: MediaStream | null = null;
  private recProcessor: ScriptProcessorNode | null = null;
  private recChunks: Float32Array[] = [];
  private activeListenId: string | null = null;
  private listenTimer: ReturnType<typeof setInterval> | null = null;
  private gumTimer: ReturnType<typeof setTimeout> | null = null;
  private heardSpeech = false;
  private listenStartedAt = 0;
  private lastVoiceAt = 0;
  private lastLevelSentAt = 0;

  private sound: {
    token: string;
    stop: (ms: number) => void;
    duck: (active: boolean) => void;
  } | null = null;

  private playCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private playQueue: VoicePlayChunkPayload[] = [];
  private isPlaying = false;
  private playbackRunId = 0;
  private cancelActiveChunk: (() => void) | null = null;
  private meterRaf: number | null = null;

  constructor(
    private readonly onLevel?: (level: number) => void,
    private readonly options: LassoVoiceAudioEngineOptions = {}
  ) {}

  async startListening(payload: VoiceStartListenPayload): Promise<void> {
    this.stopListening(false);
    this.activeListenId = payload.requestId;
    this.recChunks = [];
    this.heardSpeech = false;
    this.listenStartedAt = performance.now();
    this.lastVoiceAt = this.listenStartedAt;

    const gumTimeoutMs = this.options.getUserMediaTimeoutMs ?? Math.max(3000, Math.min(payload.maxInitialWaitMs, 10_000));
    let timedOut = false;
    let localGumTimer: ReturnType<typeof setTimeout> | null = null;
    const clearLocalGumTimer = () => {
      if (localGumTimer !== null) {
        globalThis.clearTimeout(localGumTimer);
        if (this.gumTimer === localGumTimer) this.gumTimer = null;
        localGumTimer = null;
      }
    };
    try {
      const gumPromise = navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      void gumPromise.then(
        lateStream => {
          if (timedOut || this.activeListenId !== payload.requestId) {
            lateStream.getTracks().forEach(t => t.stop());
          }
        },
        () => {}
      );
      const stream = await Promise.race([
        gumPromise,
        new Promise<never>((_, reject) => {
          localGumTimer = globalThis.setTimeout(() => {
            timedOut = true;
            if (this.gumTimer === localGumTimer) this.gumTimer = null;
            localGumTimer = null;
            reject(new Error('getUserMedia timeout'));
          }, gumTimeoutMs);
          this.gumTimer = localGumTimer;
        })
      ]);
      clearLocalGumTimer();
      if (this.activeListenId !== payload.requestId) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }

      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(2048, 1, 1);

      processor.onaudioprocess = ev => {
        if (this.activeListenId !== payload.requestId) return;
        const input = ev.inputBuffer.getChannelData(0);
        const copy = new Float32Array(input.length);
        copy.set(input);
        this.recChunks.push(copy);

        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / Math.max(1, input.length));
        const db = 20 * Math.log10(Math.max(rms, 1e-6));
        const norm = Math.max(0.06, Math.min(1, (db + 55) / 50));

        const now = performance.now();
        if (db > -36) {
          this.heardSpeech = true;
          this.lastVoiceAt = now;
        }
        this.onLevel?.(norm);
        if (now - this.lastLevelSentAt > 65) {
          this.lastLevelSentAt = now;
          window.voiceCapsule.sendAudioLevel('listening', norm, this.heardSpeech);
        }
      };

      source.connect(processor);
      processor.connect(ctx.destination);
      this.recStream = stream;
      this.recCtx = ctx;
      this.recProcessor = processor;

      this.listenTimer = globalThis.setInterval(() => {
        if (this.activeListenId !== payload.requestId) return;
        const now = performance.now();
        if (this.heardSpeech && now - this.lastVoiceAt >= payload.trailingSilenceMs) {
          this.stopListening(true);
        } else if (!this.heardSpeech && now - this.listenStartedAt >= payload.maxInitialWaitMs) {
          this.stopListening(false);
        } else if (now - this.listenStartedAt >= payload.maxTotalDurationMs) {
          this.stopListening(this.heardSpeech);
        }
      }, 60);
    } catch {
      clearLocalGumTimer();
      if (this.activeListenId === payload.requestId) {
        this.stopListening(false);
      }
    }
  }

  stopListening(keepAudio: boolean): void {
    const reqId = this.activeListenId;
    this.activeListenId = null;
    if (this.gumTimer !== null) {
      globalThis.clearTimeout(this.gumTimer);
      this.gumTimer = null;
    }
    if (this.listenTimer !== null) {
      globalThis.clearInterval(this.listenTimer);
      this.listenTimer = null;
    }
    const sampleRate = this.recCtx?.sampleRate ?? 48000;
    const chunks = this.recChunks;
    this.recChunks = [];
    if (this.recProcessor) {
      this.recProcessor.disconnect();
      this.recProcessor = null;
    }
    if (this.recStream) {
      this.recStream.getTracks().forEach(t => t.stop());
      this.recStream = null;
    }
    if (this.recCtx) {
      void Promise.resolve(this.recCtx.close()).catch(() => {});
      this.recCtx = null;
    }
    if (reqId) {
      const wav = keepAudio && chunks.length > 0 ? encode16kMonoWav(chunks, sampleRate) : null;
      window.voiceCapsule.sendRecordedAudio(reqId, wav);
    }
  }

  // Stream from disk instead of decoding an entire overnight track into memory.
  soundCommand(command: VoiceSoundCommand): void {
    if (command.kind === 'duck') { this.sound?.duck(command.active); return; }
    if (command.kind === 'stop') {
      if (this.sound?.token === command.token) this.sound.stop(command.fadeMs);
      return;
    }
    this.sound?.stop(0);
    const audio = new Audio(command.url);
    audio.loop = true;
    audio.volume = 0;
    const started = Date.now();
    let timer: number;
    let fadeAt = command.fadeAt;
    let endAt = command.endAt;
    let fadeVolume: number | undefined;
    let duck = this.isPlaying ? 0.15 : 1;
    let target = duck;
    const finish = (error?: string) => {
      if (this.sound?.token !== command.token) return;
      this.sound = null;
      clearTimeout(timer);
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      window.voiceCapsule.soundEnded(command.token, error);
    };
    const update = () => {
      clearTimeout(timer);
      const now = Date.now();
      if (endAt !== undefined && now >= endAt) { finish(); return; }
      const rise = command.fadeInMs ? Math.min(1, Math.max(0, now - started) / command.fadeInMs) : 1;
      const fall = endAt !== undefined && fadeAt !== undefined && now >= fadeAt
        ? (endAt - now) / (endAt - fadeAt) : 1;
      duck += Math.sign(target - duck) * Math.min(0.15, Math.abs(target - duck));
      audio.volume = fadeVolume === undefined
        ? computeSceneSoundAmplitude({ volume: command.volume, loudnessLufs: command.loudnessLufs, rise, fall, duck })
        : fadeVolume * fall;
      // No polling during the steady part of a long track.
      if (duck !== target || fall < 1 || rise < 1) timer = window.setTimeout(update, 30);
      else if (endAt !== undefined) timer = window.setTimeout(update, (fadeAt ?? endAt) - now);
    };
    this.sound = {
      token: command.token,
      duck: active => { target = active ? 0.15 : 1; update(); },
      stop: ms => {
        if (!ms || audio.paused) { finish(); return; }
        fadeVolume = audio.volume;
        fadeAt = Date.now();
        endAt = fadeAt + ms;
        clearTimeout(timer);
        timer = window.setTimeout(update, Math.min(ms, 20));
      }
    };
    audio.onerror = () => finish(audio.error?.message || '无法解码场景声音');
    update();
    if (this.sound) void audio.play().catch(error => finish(String(error)));
  }

  enqueueChunk(payload: VoicePlayChunkPayload): void {
    this.playQueue.push(payload);
    if (!this.isPlaying) void this.drainQueue();
  }

  stopPlayback(): void {
    this.playbackRunId += 1;
    this.sound?.duck(false);
    this.playQueue = [];
    this.isPlaying = false;
    if (this.meterRaf !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.meterRaf);
      this.meterRaf = null;
    }
    if (this.cancelActiveChunk) {
      const cancel = this.cancelActiveChunk;
      this.cancelActiveChunk = null;
      cancel();
    }
    if (this.currentSource) {
      try {
        this.currentSource.onended = null;
        this.currentSource.stop();
      } catch {}
      this.currentSource = null;
    }
  }

  dispose(): void {
    this.sound?.stop(0);
    this.stopListening(false);
    this.stopPlayback();
    if (this.playCtx) {
      void Promise.resolve(this.playCtx.close()).catch(() => {});
      this.playCtx = null;
      this.analyser = null;
    }
  }

  private ensurePlayCtx(): AudioContext {
    if (!this.playCtx || this.playCtx.state === 'closed') {
      this.playCtx = new AudioContext();
      this.analyser = this.playCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.connect(this.playCtx.destination);
    }
    if (this.playCtx.state === 'suspended') void Promise.resolve(this.playCtx.resume()).catch(() => {});
    return this.playCtx;
  }

  private startMeter(): void {
    if (this.meterRaf !== null || !this.analyser || typeof requestAnimationFrame !== 'function') return;
    const data = new Uint8Array(this.analyser.fftSize);
    const loop = () => {
      if (!this.isPlaying || !this.analyser) {
        this.meterRaf = null;
        return;
      }
      this.analyser.getByteTimeDomainData(data);
      let sumSq = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sumSq += v * v;
      }
      this.onLevel?.(Math.max(0.1, Math.min(1, Math.sqrt(sumSq / data.length) * 3.8)));
      this.meterRaf = requestAnimationFrame(loop);
    };
    this.meterRaf = requestAnimationFrame(loop);
  }

  private async drainQueue(): Promise<void> {
    if (this.isPlaying) return;
    const runId = ++this.playbackRunId;
    this.isPlaying = true;
    const ctx = this.ensurePlayCtx();
    this.startMeter();
    const isCurrentRun = () => this.playbackRunId === runId && this.isPlaying;
    const raceWithStop = <T>(promise: Promise<T>): Promise<T | 'stopped'> =>
      new Promise<T | 'stopped'>((resolve, reject) => {
        if (!isCurrentRun()) { resolve('stopped'); return; }
        let settled = false;
        const cancel = () => {
          if (settled) return;
          settled = true;
          if (this.cancelActiveChunk === cancel) this.cancelActiveChunk = null;
          resolve('stopped');
        };
        this.cancelActiveChunk = cancel;
        promise.then(
          val => {
            if (settled) return;
            settled = true;
            if (this.cancelActiveChunk === cancel) this.cancelActiveChunk = null;
            resolve(val);
          },
          err => {
            if (settled) return;
            settled = true;
            if (this.cancelActiveChunk === cancel) this.cancelActiveChunk = null;
            reject(err);
          }
        );
      });

    try {
      if (ctx.state === 'suspended') {
        const resumeTimeoutMs = this.options.resumeTimeoutMs ?? 2500;
        let timer: ReturnType<typeof setTimeout> | null = null;
        await raceWithStop(
          Promise.race([
            Promise.resolve(ctx.resume()).catch(() => {}),
            new Promise<void>(resolve => {
              timer = globalThis.setTimeout(resolve, resumeTimeoutMs);
            })
          ]).finally(() => {
            if (timer !== null) globalThis.clearTimeout(timer);
          })
        );
        if (!isCurrentRun()) return;
      }

      while (this.playQueue.length > 0 && isCurrentRun()) {
        const next = this.playQueue.shift()!;
        let abortedByWatchdog = false;
        try {
          const decoded = await raceWithStop(
            ctx.decodeAudioData(base64ToArrayBuffer(next.audioBase64).slice(0))
          );
          if (decoded === 'stopped' || !isCurrentRun()) break;
          const buf = decoded;
          await new Promise<void>(resolve => {
            let settled = false;
            let stallTimer: ReturnType<typeof setTimeout> | null = null;
            let durationTimer: ReturnType<typeof setTimeout> | null = null;
            const src = ctx.createBufferSource();
            const cleanup = () => {
              if (settled) return false;
              settled = true;
              if (stallTimer !== null) { globalThis.clearTimeout(stallTimer); stallTimer = null; }
              if (durationTimer !== null) { globalThis.clearTimeout(durationTimer); durationTimer = null; }
              if (this.cancelActiveChunk === onStop) this.cancelActiveChunk = null;
              src.onended = null;
              if (this.currentSource === src) this.currentSource = null;
              return true;
            };
            const resetDamagedContext = () => {
              abortedByWatchdog = true;
              this.playQueue = [];
              try { src.stop(); } catch {}
              if (this.playCtx === ctx) {
                void Promise.resolve(ctx.close()).catch(() => {});
                this.playCtx = null;
                this.analyser = null;
              }
            };
            const onStop = () => {
              if (!cleanup()) return;
              try { src.stop(); } catch {}
              resolve();
            };

            src.buffer = buf;
            const channels = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
            const gainNode = ctx.createGain();
            gainNode.gain.value = computeSpeechNormalizationGain(channels);
            src.connect(gainNode);
            gainNode.connect(this.analyser || ctx.destination);
            src.onended = () => {
              if (!cleanup()) return;
              resolve();
            };
            this.cancelActiveChunk = onStop;
            this.currentSource = src;
            this.sound?.duck(true);

            const startCtxTime = ctx.currentTime;
            const clockStallMs = this.options.clockStallMs ?? 4000;
            const baseTimeoutMs = this.options.chunkTimeoutBaseMs ?? 15_000;
            const paddingMs = this.options.chunkTimeoutPaddingMs ?? 15_000;
            const maxChunkMs = Math.max(baseTimeoutMs, Math.ceil((Number.isFinite(buf.duration) ? buf.duration : 0) * 1000) + paddingMs);

            stallTimer = globalThis.setTimeout(() => {
              if (settled) return;
              if (ctx.currentTime - startCtxTime < 0.05) {
                if (!cleanup()) return;
                resetDamagedContext();
                resolve();
              }
            }, clockStallMs);

            durationTimer = globalThis.setTimeout(() => {
              if (!cleanup()) return;
              resetDamagedContext();
              resolve();
            }, maxChunkMs);

            try {
              src.start();
            } catch {
              if (cleanup()) resolve();
            }
          });
          if (!isCurrentRun()) break;
          window.voiceCapsule.sendPlaybackChunkDone(next.chunkId);
          if (abortedByWatchdog) break;
        } catch {
          if (!isCurrentRun()) break;
          window.voiceCapsule.sendPlaybackChunkDone(next.chunkId);
        }
      }
    } finally {
      if (this.playbackRunId === runId) {
        this.isPlaying = false;
        if (this.meterRaf !== null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.meterRaf);
          this.meterRaf = null;
        }
        this.sound?.duck(false);
        window.voiceCapsule.sendPlaybackQueueEmpty();
      }
    }
  }
}
