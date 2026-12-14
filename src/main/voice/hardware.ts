import { app } from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { VoiceAudioOutput, VoiceScheduleRule } from '../../shared/voice';
import { isIsolatedShotsEnv } from './storage';

const execFileAsync = promisify(execFile);

export class VoiceHardwareController {
  private savedVolume: number | null = null;
  private savedMuted: boolean | null = null;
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

  holdWakeAssertion(seconds = 600): void {
    if (isIsolatedShotsEnv()) return;
    this.releaseWakeAssertion();
    try {
      this.caffeinateProc = spawn('/usr/bin/caffeinate', ['-u', '-d', '-i', '-t', String(seconds)], { stdio: 'ignore' });
    } catch {
      this.caffeinateProc = null;
    }
  }

  releaseWakeAssertion(): void {
    if (this.caffeinateProc && !this.caffeinateProc.killed) this.caffeinateProc.kill('SIGTERM');
    this.caffeinateProc = null;
  }

  private async readCurrentVolume(): Promise<void> {
    if (isIsolatedShotsEnv()) return;
    try {
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', 'get volume settings'], { timeout: 3000 });
      const m = stdout.match(/output volume:(\d+)/);
      if (m) this.savedVolume = Number(m[1]);
      if (stdout.includes('output muted:true')) this.savedMuted = true;
      else if (stdout.includes('output muted:false')) this.savedMuted = false;
    } catch {
      // ignore
    }
  }

  private async setSystemVolume(volume: number, unmute: boolean): Promise<void> {
    if (isIsolatedShotsEnv()) return;
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    await execFileAsync('/usr/bin/osascript', ['-e', `set volume output volume ${clamped}`], { timeout: 3000 }).catch(() => {});
    if (unmute) {
      await execFileAsync('/usr/bin/osascript', ['-e', 'set volume output muted false'], { timeout: 3000 }).catch(() => {});
    }
  }

  async prepareScheduledAudioSession(rule: VoiceScheduleRule): Promise<string> {
    this.holdWakeAssertion(600);
    if (!this.sessionActive) {
      await this.readCurrentVolume();
      this.savedOutputName = await this.getCurrentOutputName();
      this.sessionActive = true;
    }

    let chosenOutput = this.savedOutputName || 'default';
    const wantDevice = rule.audioOutputName.trim();
    const btTarget = rule.bluetoothTarget.trim();

    if (btTarget) {
      const connected = await this.connectBluetooth(btTarget, rule.connectTimeoutSeconds || 7);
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
    if (!matched && rule.fallbackOutputName.trim()) {
      const fallback = await this.switchOutputDevice(rule.fallbackOutputName.trim());
      if (fallback) chosenOutput = fallback;
    }

    if (rule.targetVolume >= 0) await this.setSystemVolume(rule.targetVolume, true);
    return chosenOutput;
  }

  async restoreAudioSession(): Promise<void> {
    if (!this.sessionActive) {
      this.releaseWakeAssertion();
      return;
    }
    if (!isIsolatedShotsEnv()) {
      if (this.savedVolume !== null) {
        await execFileAsync('/usr/bin/osascript', ['-e', `set volume output volume ${this.savedVolume}`], { timeout: 3000 }).catch(() => {});
      }
      if (this.savedMuted !== null) {
        await execFileAsync('/usr/bin/osascript', ['-e', `set volume output muted ${this.savedMuted ? 'true' : 'false'}`], { timeout: 3000 }).catch(() => {});
      }
      if (this.savedOutputName) await this.switchOutputDevice(this.savedOutputName);
    }
    this.savedVolume = null;
    this.savedMuted = null;
    this.savedOutputName = null;
    this.sessionActive = false;
    this.releaseWakeAssertion();
  }

  async speakEmergencyFallback(text: string, signal?: AbortSignal): Promise<void> {
    if (isIsolatedShotsEnv()) return;
    await execFileAsync('/usr/bin/say', ['-v', 'Tingting', text], { timeout: 25_000, signal }).catch(() => {});
  }
}
