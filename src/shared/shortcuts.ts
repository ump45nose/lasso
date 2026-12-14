import { captureModeLabels, captureModes, type CaptureMode } from './capture';

export type GlobalActionId =
  | CaptureMode
  | 'repeat-last'
  | 'scroll-capture'
  | 'delay-3s'
  | 'delay-5s'
  | 'delay-10s'
  | 'pin-clipboard'
  | 'open-launcher'
  | 'voice-talk'
  | 'voice-talk-en'
  | 'open-translator'
  | 'open-clipboard-history'
  | 'toggle-notes'
  | 'open-finder-panel'
  | 'snap-left-half'
  | 'snap-right-half'
  | 'snap-maximize'
  | 'snap-center'
  | 'snap-left-third'
  | 'snap-center-third'
  | 'snap-right-third'
  | 'snap-left-two-thirds'
  | 'snap-right-two-thirds'
  | 'snap-coding-ai'
  | 'snap-equal-split'
  | 'snap-prev-display'
  | 'snap-next-display'
  | 'pinch-zoom-in'
  | 'pinch-zoom-out'
  | 'smart-zoom';

export const globalActionIds: GlobalActionId[] = [
  ...captureModes,
  'repeat-last',
  'scroll-capture',
  'delay-3s',
  'delay-5s',
  'delay-10s',
  'pin-clipboard',
  'open-launcher',
  'voice-talk',
  'voice-talk-en',
  'open-translator',
  'open-clipboard-history',
  'toggle-notes',
  'open-finder-panel',
  'snap-left-half',
  'snap-right-half',
  'snap-maximize',
  'snap-center',
  'snap-left-third',
  'snap-center-third',
  'snap-right-third',
  'snap-left-two-thirds',
  'snap-right-two-thirds',
  'snap-coding-ai',
  'snap-equal-split',
  'snap-prev-display',
  'snap-next-display',
  'pinch-zoom-in',
  'pinch-zoom-out',
  'smart-zoom'
];

export const globalActionLabels: Record<GlobalActionId, string> = {
  ...captureModeLabels,
  'repeat-last': '重截上次区域',
  'scroll-capture': '滚动长截图',
  'delay-3s': '延时 3 秒截图',
  'delay-5s': '延时 5 秒截图',
  'delay-10s': '延时 10 秒截图',
  'pin-clipboard': '贴出剪贴板内容',
  'open-launcher': '打开 AI 对话窗',
  'voice-talk': '语音对话',
  'voice-talk-en': '英语语音对话',
  'open-translator': '输入翻译',
  'open-clipboard-history': '剪贴板历史',
  'toggle-notes': '浮动便签',
  'open-finder-panel': '访达动作面板',
  'snap-left-half': '窗口左半屏',
  'snap-right-half': '窗口右半屏',
  'snap-maximize': '窗口最大化',
  'snap-center': '窗口居中',
  'snap-left-third': '窗口左 1/3',
  'snap-center-third': '窗口中 1/3',
  'snap-right-third': '窗口右 1/3',
  'snap-left-two-thirds': '窗口左 2/3',
  'snap-right-two-thirds': '窗口右 2/3',
  'snap-coding-ai': '2:1 双栏分屏',
  'snap-equal-split': '1:1 双栏分屏',
  'snap-prev-display': '移至左显示器',
  'snap-next-display': '移至右显示器',
  'pinch-zoom-in': '双指捏合放大',
  'pinch-zoom-out': '双指捏合缩小',
  'smart-zoom': '双指双击智能缩放'
};

export type NativeGestureActionId = 'pinch-zoom-in' | 'pinch-zoom-out' | 'smart-zoom';
export const nativeGestureActionIds: readonly NativeGestureActionId[] = ['pinch-zoom-in', 'pinch-zoom-out', 'smart-zoom'];
export function isNativeGestureAction(action: GlobalActionId): action is NativeGestureActionId {
  return action === 'pinch-zoom-in' || action === 'pinch-zoom-out' || action === 'smart-zoom';
}

export type EditorActionId = 'text-select' | 'select' | 'arrow' | 'line' | 'rectangle' | 'ellipse' | 'pen' | 'highlight' | 'text' | 'number' | 'redact' | 'mosaic' | 'blur' | 'crop' | 'picker' | 'copy' | 'save' | 'quick-save' | 'pin';
export const editorActionIds: EditorActionId[] = ['text-select', 'select', 'arrow', 'line', 'rectangle', 'ellipse', 'pen', 'highlight', 'text', 'number', 'redact', 'mosaic', 'blur', 'crop', 'picker', 'copy', 'save', 'quick-save', 'pin'];
export const editorActionLabels: Record<EditorActionId, string> = {
  'text-select': '文字选择', select: '对象选择', arrow: '箭头', line: '直线', rectangle: '矩形', ellipse: '椭圆',
  pen: '画笔', highlight: '高亮', text: '文字', number: '序号', redact: '遮挡', mosaic: '马赛克', blur: '模糊',
  crop: '裁剪', picker: '取色', copy: '复制', save: '保存', 'quick-save': '快速保存', pin: '贴图'
};
export type EditorShortcutMap = Record<EditorActionId, string>;
export function defaultEditorShortcuts(): EditorShortcutMap {
  return {
    'text-select': 'O', select: 'V', arrow: 'A', line: 'L', rectangle: 'R', ellipse: 'E', pen: 'P', highlight: 'H',
    text: 'T', number: 'N', redact: 'B', mosaic: 'M', blur: 'U', crop: 'C', picker: 'I', copy: 'Enter',
    save: 'CommandOrControl+S', 'quick-save': 'CommandOrControl+Shift+S', pin: 'F3'
  };
}
export type IgnoredAppScope = 'selection' | 'shortcuts' | 'capture-candidates';
export interface IgnoredAppRule { bundleId: string; name: string; enabled: boolean; scopes: IgnoredAppScope[] }

const modifierAliases: Record<string, string> = { command: 'command', commandorcontrol: 'command', super: 'command', control: 'control', alt: 'alt', option: 'alt', shift: 'shift' };
const modifierOrder = ['command', 'control', 'alt', 'shift'];
const namedKeys = new Set(['space', 'enter', 'tab', 'escape', 'backspace', 'delete', 'insert', 'home', 'end', 'pageup', 'pagedown', 'up', 'down', 'left', 'right', 'plus', 'minus', 'equal', 'comma', 'period', 'slash', 'backslash', 'semicolon', 'quote', 'backtick', 'bracketleft', 'bracketright']);
const keyAliases: Record<string, string> = { return: 'enter', esc: 'escape', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right', '-': 'minus', '=': 'equal', ',': 'comma', '.': 'period', '/': 'slash', '\\': 'backslash', ';': 'semicolon', "'": 'quote', '`': 'backtick', '[': 'bracketleft', ']': 'bracketright' };
function shortcutParts(value: string): { modifiers: string[]; key: string } | null {
  const parts = value.toLowerCase().split('+');
  const rawKey = parts.pop()!;
  const key = Object.hasOwn(keyAliases, rawKey) ? keyAliases[rawKey] : rawKey;
  const modifiers = parts.map(part => Object.hasOwn(modifierAliases, part) ? modifierAliases[part] : '');
  if (modifiers.some(part => !part) || new Set(modifiers).size !== modifiers.length ||
    !(/^[a-z0-9]$/.test(key) || /^f(?:[1-9]|1[0-9]|2[0-4])$/.test(key) || namedKeys.has(key))) return null;
  return { modifiers, key };
}
/** macOS aliases and modifier order share one identity for conflict detection. */
export function canonicalShortcut(value: string): string {
  if (!value) return '';
  const parts = shortcutParts(value);
  return parts ? [...modifierOrder.filter(modifier => parts.modifiers.includes(modifier)), parts.key].join('+') : value.toLowerCase();
}
/** Function keys can stand alone; other global keys need a modifier. Empty unbinds. */
export function isValidShortcut(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value) return true;
  const parts = shortcutParts(value);
  return !!parts && (parts.modifiers.length > 0 || /^f\d+$/.test(parts.key));
}
export function validateEditorShortcuts(map: EditorShortcutMap): string | null {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return '编辑器快捷键配置无效';
  const seen = new Map<string, EditorActionId>();
  for (const action of editorActionIds) {
    const value = map[action];
    if (typeof value !== 'string' || (value && !shortcutParts(value))) return `${editorActionLabels[action]}快捷键无效，请使用单键或修饰键组合`;
    if (!value) continue;
    const key = canonicalShortcut(value), other = seen.get(key);
    if (other) return `${editorActionLabels[action]}与${editorActionLabels[other]}快捷键重复`;
    seen.set(key, action);
  }
  return null;
}

const macKeyCodes: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, equal: 24, plus: 24, '9': 25, '7': 26, minus: 27, '8': 28, '0': 29,
  bracketright: 30, o: 31, u: 32, bracketleft: 33, i: 34, p: 35, enter: 36, l: 37, j: 38, quote: 39, k: 40,
  semicolon: 41, backslash: 42, comma: 43, slash: 44, n: 45, m: 46, period: 47, tab: 48, space: 49, backtick: 50,
  backspace: 51, escape: 53,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  f13: 105, f14: 107, f15: 113, f16: 106, f17: 64, f18: 79, f19: 80, f20: 90,
  home: 115, pageup: 116, delete: 117, end: 119, pagedown: 121, left: 123, right: 124, down: 125, up: 126
};

const macKeypadAlias: Record<number, number> = {
  24: 69, // Equal -> KeypadPlus
  27: 78, // Minus -> KeypadMinus
  29: 82  // 0 -> Keypad0
};

export interface MacHotKeySpec {
  keyCode: number;
  keypadAliasKeyCode?: number;
  carbonModifiers: number;
  cgFlags: number;
}

export function parseMacHotKey(shortcut: string): MacHotKeySpec | null {
  if (!shortcut) return null;
  const parts = shortcutParts(shortcut);
  if (!parts) return null;
  const keyCode = macKeyCodes[parts.key];
  if (keyCode === undefined) return null;
  let carbonModifiers = 0;
  let cgFlags = 0;
  for (const mod of parts.modifiers) {
    if (mod === 'command') { carbonModifiers |= 256; cgFlags |= 0x100000; }
    else if (mod === 'shift') { carbonModifiers |= 512; cgFlags |= 0x20000; }
    else if (mod === 'alt') { carbonModifiers |= 2048; cgFlags |= 0x80000; }
    else if (mod === 'control') { carbonModifiers |= 4096; cgFlags |= 0x40000; }
  }
  return { keyCode, keypadAliasKeyCode: macKeypadAlias[keyCode], carbonModifiers, cgFlags };
}
