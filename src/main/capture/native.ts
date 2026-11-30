import { app, BrowserWindow, type NativeImage } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Settings } from '../../shared/contracts';
import type { CaptureRect, RegionCandidate, CaptureWindow } from '../../shared/capture';
import type { ScreenshotSettings } from '../../shared/screenshot-settings';
export type NativeCapturePreferences = Pick<ScreenshotSettings,'includeCursor'|'showCrosshair'|'showLoupeGrid'|'loupeMagnification'|'loupeColorFormat'>;
export interface NativeFrame { id: string; width: number; height: number; scale: number; bounds: CaptureRect; hostTimeMs: number; captureMs: number; queueMs: number; completionMs: number; workMs: number }
export interface NativePixels { width: number; height: number; data: Uint8Array }
export interface NativeCaptureEvent { session: string; type: 'copy'|'last'|'shown'|'hover'|'mode'|'select'|'window'|'scroll'|'screen'|'cancel'|'retry'|'display'; x?: number; y?: number; mode?: 'area'|'window'|'scroll'; rect?: CaptureRect; kind?: 'rect'|'area'; id?: number; displayId?: number; shadow?: boolean; nativeReadyMs?: number }
export interface NativeCapture {
  encodePng(bitmap:Buffer,width:number,height:number):Promise<Buffer>;
  warmup(theme: Record<string, unknown>, callback?: (event: NativeCaptureEvent) => void): void;
  createFrame(options: {width:number;height:number;data:Buffer;logicalX?:number;logicalY?:number;logicalWidth?:number;logicalHeight?:number}): NativeFrame;
  capture(options: { displayId: number; bounds: CaptureRect; windowId?: number; shadow?: boolean; includeCursor: boolean; exclude: number[]; needHostTime?: boolean }): Promise<NativeFrame>;
  pixels(frameId: string, options: { format: 'rgba'|'bgra'; rect?: CaptureRect; maxWidth?: number }): Promise<NativePixels>;
  show(options: { frameId: string; session: string; mode: 'rect'|'area'|'window'|'scroll'; windows: CaptureWindow[]; candidates: RegionCandidate[]; fixedSize?:{width:number;height:number}; displayId?: number; allowDisplaySwitch?: boolean }): void;
  update(options: { session: string; candidates?: RegionCandidate[]; message?: string; resume?: boolean }): void;
  hide(): void; focus(): void; release(id: string): void; invalidate(): void;
  setInlinePresentation(handle: Buffer, inline: boolean): void;
  windowID(handle: Buffer): number;
  snapshot(): { visible: number; focused: number; frameCount: number; windowId: number; session: string; mode: string; selection: CaptureRect; bounds: CaptureRect; color: string; position: string; loupe: CaptureRect; loupePicture: CaptureRect; loupeCenter: CaptureRect; colorBounds: CaptureRect; colorTextWidth: number; showCrosshair: number; crosshairVisible: number; showLoupeGrid: number; loupeGridVisible: number; loupeGrid: CaptureRect; loupeGridStep: number; loupeGridOffset: number; loupeGridLineWidth: number; loupeRasterScale: number; loupeMagnification: number; loupeColorFormat: string };
}
function requireNative() { return require(join(__dirname, 'native/capture-native.node')) as NativeCapture; }
export function encodeHistoryPng(image: NativeImage): Promise<Buffer> {
  const {width,height}=image.getSize();
  return requireNative().encodePng(image.toBitmap(),width,height);
}
function nativeTheme() {
  const theme = JSON.parse(readFileSync(join(__dirname, 'native/capture-theme.json'), 'utf8'));
  theme.icons = Object.fromEntries(Object.entries(theme.icons).map(([name, path]) => [name, join(__dirname, 'native', path as string)]));
  return theme;
}
export function loadNativeCapture(
  callback: (event: NativeCaptureEvent) => void,
  settings?: Pick<Settings,'fonts'|'importedFonts'>,
  screenshot?: NativeCapturePreferences
): NativeCapture {
  const native = requireNative();
  const theme = settings && screenshot ? appearanceTheme(settings, screenshot) : nativeTheme();
  native.warmup(theme, callback);
  return native;
}
/** Register actual visible Lasso surface windows, preserving normal windows such as pins. */
export function excludedCaptureWindows(native: NativeCapture): number[] {
  return BrowserWindow.getAllWindows().filter(window => {
    if (window.isDestroyed() || !window.isVisible()) return false;
    const url = window.webContents.getURL();
    return !url.includes('surface=pin') && (url.includes('surface=action-bar') || url.includes('surface=screenshot') || url.includes('surface=recording') || url.includes('surface=island') || url.includes('surface=edge-notes') || url.includes('surface=finder-panel') || !url.includes('surface='));
  }).map(window => native.windowID(window.getNativeWindowHandle()));
}

function appearanceTheme(settings:Pick<Settings,'fonts'|'importedFonts'>,screenshot:NativeCapturePreferences){
  const theme=nativeTheme();
  if(settings.fonts.ui)theme.uiFonts.unshift(settings.fonts.ui);
  if(settings.fonts.mono)theme.monoFonts.unshift(settings.fonts.mono);
  theme.fontFiles=settings.importedFonts.map(font=>join(app.getPath('userData'),'fonts',font.file));
  Object.assign(theme,{showCrosshair:screenshot.showCrosshair,showLoupeGrid:screenshot.showLoupeGrid,loupeMagnification:screenshot.loupeMagnification,loupeColorFormat:screenshot.loupeColorFormat});
  return theme;
}

export function updateNativeAppearance(native:NativeCapture,settings:Pick<Settings,'fonts'|'importedFonts'>,screenshot:NativeCapturePreferences){
  native.warmup(appearanceTheme(settings,screenshot));
}

export function prewarmNativeCapture(){
  requireNative().warmup(nativeTheme());
}
