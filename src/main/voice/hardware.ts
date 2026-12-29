import { app } from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { VoiceAudioOutput, VoiceScheduleRule } from '../../shared/voice';
import { isIsolatedShotsEnv } from './storage';

const execFileAsync = promisify(execFile);

export class VoiceHardwareController {
  constructor(private readonly log: (message: string) => void) {}

  private savedDeviceVolumes = new Map<string, { volume: number | null; muted: boolean | null }>();
  private savedOutputName: string | null = null;
  private caffeinateProc: ChildProcess | null = null;
  private sessionActive = false;

  private routerBinaryPath(): string {
    const candidates = [
      join(app.getAppPath(), 'dist', 'native', 'voice-audio-router'),
      join(process.resourcesPath || '', 'app', 'dist', 'native', 'voice-audio-router'),
      join(process.cwd(), 'dist', 'native', 'voice-audio-router')
    ];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return candidates[0];
  }

  private async runRouter(args: string[], timeoutMs = 8000): Promise<string | null> {
    if (isIsolatedShotsEnv()) return null;
    const bin = this.routerBinaryPath();
    if (!existsSync(bin)) return null;
    try {
      const { stdout } = await execFileAsync(bin, args, { timeout: timeoutMs });
      return stdout.trim();
    } catch {
      return null;
    }
  }

  async notifyReviewUpdated(kind: 'daily' | 'weekly', date: string, reviewId: string): Promise<void> {
    await this.runRouter(['notify', 'com.yuwk.nook.reviewUpdated', JSON.stringify({ kind, date, review_id: reviewId })], 3000);
  }

  async listAudioOutputs(): Promise<VoiceAudioOutput[]> {
    if (isIsolatedShotsEnv()) {
      return [
        { id: 1, uid: 'BuiltInSpeakerDevice', name: 'MacBook Pro扬声器', isDefault: true }
      ];
    }
    const raw = await this.runRouter(['list-outputs'], 4000);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as VoiceAudioOutput[]) : [];
    } catch {
      return [];
    }
  }

  async getCurrentOutputName(): Promise<string | null> {
    return (await this.runRouter(['get-output'], 3000)) || null;
  }

  async switchOutputDevice(nameHint: string): Promise<string | null> {
    if (!nameHint.trim()) return null;
    const raw = await this.runRouter(['set-output', nameHint.trim()], 4000);
    if (!raw) return null;
    try {
      const info = JSON.parse(raw) as VoiceAudioOutput;
      return info.name || nameHint;
    } catch {
      return nameHint;
    }
  }

  private async connectBluetooth(target: string, timeoutSeconds: number): Promise<boolean> {
    if (isIsolatedShotsEnv() || !target.trim()) return false;
    const timeout = Math.max(3, Math.min(15, timeoutSeconds));
    const nativeRes = await this.runRouter(['connect-bluetooth', target.trim(), String(timeout)], (timeout + 2) * 1000);
    if (nativeRes !== null) return true;

    const blueutil = '/opt/homebrew/bin/blueutil';
    if (existsSync(blueutil)) {
      try {
        const { stdout } = await execFileAsync(blueutil, ['--is-connected', target.trim()], { timeout: 3000 });
        if (stdout.trim() === '1') return true;
        await execFileAsync(blueutil, ['--connect', target.trim()], { timeout: timeout * 1000 });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  holdWakeAssertion(scene?: 'wake' | 'bedtime'): void {
    if (isIsolatedShotsEnv()) return;
    this.releaseWakeAssertion();
    try {
      const flags = scene === 'bedtime' ? ['-i'] : ['-u', '-d', '-i'];
      // Tie unbounded assertions to the app even if it exits abnormally.
      if (scene) flags.push('-w', String(process.pid));
      else flags.push('-t', '600');
      this.caffeinateProc = spawn('/usr/bin/caffeinate', flags, { stdio: 'ignore' });
      this.caffeinateProc.on('error', error => this.log(`防休眠失败 ${error}`));
    } catch (error) {
      this.log(`防休眠失败 ${error}`);
      this.caffeinateProc = null;
    }
  }

  releaseWakeAssertion(): void {
    if (this.caffeinateProc && !this.caffeinateProc.killed) this.caffeinateProc.kill('SIGTERM');
    this.caffeinateProc = null;
  }

  private async readCurrentVolume(): Promise<{ volume: number | null; muted: boolean | null }> {
    if (isIsolatedShotsEnv()) return { volume: null, muted: null };
    try {
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', 'get volume settings'], { timeout: 3000 });
      const m = stdout.match(/output volume:(\d+)/);
      const volume = m ? Number(m[1]) : null;
      const muted = stdout.includes('output muted:true') ? true : stdout.includes('output muted:false') ? false : null;
      return { volume, muted };
    } catch (error) {
      this.log(`读取系统音量失败 ${error}`);
      return { volume: null, muted: null };
    }
  }

  private async applyVolumeState(state: { volume: number | null; muted: boolean | null }): Promise<void> {
    if (isIsolatedShotsEnv()) return;
    if (state.volume !== null) {
      await execFileAsync('/usr/bin/osascript', ['-e', `set volume output volume ${state.volume}`], { timeout: 3000 }).catch(error => this.log(`设置系统音量失败 ${error}`));
    }
    if (state.muted !== null) {
      await execFileAsync('/usr/bin/osascript', ['-e', `set volume output muted ${state.muted ? 'true' : 'false'}`], { timeout: 3000 }).catch(error => this.log(`设置系统音量失败 ${error}`));
    }
  }

  private async setSystemVolume(volume: number, unmute: boolean): Promise<void> {
    if (isIsolatedShotsEnv()) return;
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    await execFileAsync('/usr/bin/osascript', ['-e', `set volume output volume ${clamped}`], { timeout: 3000 }).catch(error => this.log(`设置系统音量失败 ${error}`));
    if (unmute) {
      await execFileAsync('/usr/bin/osascript', ['-e', 'set volume output muted false'], { timeout: 3000 }).catch(error => this.log(`设置系统音量失败 ${error}`));
    }
  }

  async prepareScheduledAudioSession(rule: VoiceScheduleRule): Promise<string> {
    this.holdWakeAssertion(rule.sound?.scene);
    if (!this.sessionActive) {
      this.savedOutputName = await this.getCurrentOutputName();
      this.savedDeviceVolumes.clear();
      this.sessionActive = true;
    }

    let chosenOutput = (await this.getCurrentOutputName()) || this.savedOutputName || 'default';
    const wantDevice = rule.audioOutputName.trim();
    const btTarget = rule.bluetoothTarget.trim();

    if (btTarget) {
      const connected = await this.connectBluetooth(btTarget, rule.connectTimeoutSeconds || 7);
      if (!connected) this.log(`蓝牙连接失败 ${btTarget}`);
      if (connected) {
        const hint = wantDevice || btTarget;
        for (let i = 0; i < 6; i++) {
          const switched = await this.switchOutputDevice(hint);
          if (switched) {
            chosenOutput = switched;
            break;
          }
          await new Promise(r => setTimeout(r, 700));
        }
      }
    } else if (wantDevice) {
      const switched = await this.switchOutputDevice(wantDevice);
      if (switched) chosenOutput = switched;
    }

    const matched = !wantDevice || chosenOutput.toLowerCase().includes(wantDevice.slice(0, 7).toLowerCase());
    if (!matched) this.log(`切换音频输出失败，目标 ${wantDevice}，当前 ${chosenOutput}`);
    if (!matched && rule.fallbackOutputName.trim()) {
      const fallback = await this.switchOutputDevice(rule.fallbackOutputName.trim());
      if (fallback) chosenOutput = fallback;
    }

    // macOS stores volume per output. Snapshot each output device right before adjusting it.
    const activeOutput = (await this.getCurrentOutputName()) || chosenOutput;
    if (activeOutput && !this.savedDeviceVolumes.has(activeOutput)) {
      const state = await this.readCurrentVolume();
      if (state.volume !== null || state.muted !== null) {
        this.savedDeviceVolumes.set(activeOutput, state);
      }
    }
    if (rule.targetVolume >= 0) await this.setSystemVolume(rule.targetVolume, true);
    return activeOutput || chosenOutput;
  }

  async restoreAudioSession(): Promise<void> {
    if (!this.sessionActive) {
      this.releaseWakeAssertion();
      return;
    }
    if (!isIsolatedShotsEnv()) {
      const currentOutput = await this.getCurrentOutputName();
      if (currentOutput && this.savedDeviceVolumes.has(currentOutput)) {
        await this.applyVolumeState(this.savedDeviceVolumes.get(currentOutput)!);
        this.savedDeviceVolumes.delete(currentOutput);
      }
      for (const [device, state] of this.savedDeviceVolumes) {
        const switched = await this.switchOutputDevice(device);
        const nowActive = switched ? await this.getCurrentOutputName() : null;
        if (nowActive === device) await this.applyVolumeState(state);
      }
      if (this.savedOutputName && (await this.getCurrentOutputName()) !== this.savedOutputName) {
        if (!await this.switchOutputDevice(this.savedOutputName)) this.log(`恢复音频输出失败 ${this.savedOutputName}`);
      }
    }
    this.savedDeviceVolumes.clear();
    this.savedOutputName = null;
    this.sessionActive = false;
    this.releaseWakeAssertion();
  }

  async speakEmergencyFallback(text: string, signal?: AbortSignal): Promise<void> {
    if (isIsolatedShotsEnv()) return;
    await execFileAsync('/usr/bin/say', ['-v', 'Tingting', text], { timeout: 25_000, signal }).catch(() => {});
  }
}
