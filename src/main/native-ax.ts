import { join } from 'node:path';
import type { CaptureRect } from '../shared/capture';

export type WindowRect = CaptureRect & { pid: number; id: number; bundleId: string };

export interface NativeAx {
  query(pid: number, x: number, y: number): Promise<{ rects: CaptureRect[]; error: number }>;
  windows(): WindowRect[];
  windowOnScreen(windowId: number): boolean;
  requestScreen(): Promise<boolean>;
  frontmostApp(): { bundleId: string; name: string; pid: number };
  paste(): void;
  pasteboardMeta(): { changeCount: number; concealed: boolean; transient?: boolean };
  pasteboardRich(): { text: string; html: string };
  activateProcess(pid: number): boolean;
  pasteToProcess(pid: number): boolean;
  captureSelectionSource(pid: number): { token: string; text: string } | null;
  replaceSelectionText(pid: number, token: string, text: string): 'replaced' | 'pending' | 'changed' | 'unavailable' | 'unsupported' | 'stale' | 'attempted';
  selectionReplacementStatus(pid: number, token: string): 'replaced' | 'pending' | 'changed' | 'unavailable';
  copySelectionToProcess(pid: number, forceKey?: boolean): boolean;
  startCopyWatch(cb: (event: { doubleCopy: boolean; timestamp: number }) => void): void;
  stopCopyWatch(): void;
  setWindowDragSnapEnabled(enabled: boolean, dwellMs?: number): void;
  startBridge(cb: (event: { name: string; payload: string }) => void): void;
  stopBridge(): void;
  postBridge(name: string, payload: string): void;
  snapWindow(x: number, y: number, w: number, h: number): boolean;
  focusedWindowFrame(): CaptureRect | null;
  startFinderTrigger(cb: (point: { x: number; y: number; trigger: 'middle' | 'right-hold' }) => void): void;
  stopFinderTrigger(): void;
  setFinderTriggerOptions(middleClick: boolean, rightHold: boolean): void;
  tileTwoWindows(x1: number, y1: number, w1: number, h1: number, x2: number, y2: number, w2: number, h2: number): number;
  notchGeometry(active?: boolean): { hasNotch: boolean; width: number; height: number; menuBarHeight: number; leftSafeWidth?: number; rightSafeWidth?: number; anchorX?: number };
  startIslandAnchorWatch(cb: () => void): void;
  stopIslandAnchorWatch(): void;
  startFullscreenWatch(cb: (fullscreen: boolean) => void): void;
  stopFullscreenWatch(): void;
  startOutsideClickWatch(handle: Buffer, cb: () => void): void;
  stopOutsideClickWatch(): void;
  setStationaryWindow(handle: Buffer, visibleOnFullScreen?: boolean): void;
  startNativeHotKeyWatch(cb: (event: { id: number; kind: 'pressed' | 'released' }) => void): void;
  stopNativeHotKeyWatch(): void;
  registerNativeHotKey(id: number, keyCode: number, carbonModifiers: number): boolean;
  unregisterNativeHotKey(id: number): void;
  pinchZoomPressed(direction: number, hotKeyId: number, requiredCGFlags: number): boolean;
  pinchZoomReleased(hotKeyId: number): void;
  smartZoom(): boolean;
  resetPinchZoom(): void;
  startActionBarShield(cb: (event: { type: 'mouseEnter' | 'mouseLeave' | 'mouseMove' | 'mouseDown' | 'mouseUp'; x: number; y: number; clickCount: number }) => void): void;
  setActionBarShield(visible: boolean, x?: number, y?: number, width?: number, height?: number): void;
  stopActionBarShield(): void;
}

let ax: NativeAx | undefined;
export const nativeAx = (): NativeAx => ax ??= require(join(__dirname, 'native/capture-ax.node'));
