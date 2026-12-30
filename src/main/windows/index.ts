import { app, globalShortcut, Menu, Tray } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWindowsCapture } from './capture';
import { createWindowsSelection } from './selection';

const shortcuts = ['Ctrl+Alt+A', 'Ctrl+Shift+4', 'Alt+Shift+S'];
let tray: Tray | undefined;
app.setName('Lasso');
if (!process.windowsStore) app.setAppUserModelId('com.yuwk.lasso');

function report(message: string) {
  console.warn(message);
  tray?.displayBalloon({ title: 'Lasso', content: message, iconType: 'info' });
}

function start() {
  Menu.setApplicationMenu(null);
  const file = join(app.getPath('userData'), 'windows.json');
  let enabled = true, shortcut = shortcuts[0];
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    enabled = saved.selection !== false;
    if (shortcuts.includes(saved.shortcut)) shortcut = saved.shortcut;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report('无法读取偏好设置，已使用默认设置。');
  }
  const save = () => {
    try { writeFileSync(file, JSON.stringify({ selection: enabled, shortcut })); }
    catch { report('无法保存偏好设置，请检查磁盘空间。'); }
  };

  tray = new Tray(join(__dirname, 'lasso.ico'));
  const capture = createWindowsCapture({ report });
  const selection = createWindowsSelection({ report: message => {
    refresh();
    report(message);
  } });
  const take = () => {
    selection.dismiss();
    void capture.start().catch(() => report('无法截取屏幕，请重试。'));
  };
  let registered = false;
  function register(next: string) {
    if (registered && next === shortcut) return;
    if (!globalShortcut.register(next, take)) {
      report(next + ' 已被占用，请在托盘中选择其他截图快捷键。');
      return;
    }
    if (registered) globalShortcut.unregister(shortcut);
    shortcut = next;
    registered = true;
    save();
  }
  function refresh() {
    tray?.setToolTip('Lasso · ' + (registered ? shortcut + ' 截图' : '点击截图'));
    tray?.setContextMenu(Menu.buildFromTemplate([
      { label: '区域截图' + (registered ? '    ' + shortcut : ''), click: () => setTimeout(take, 180) },
      { label: '截图快捷键', submenu: shortcuts.map(key => ({
        label: key, type: 'radio' as const, checked: registered && key === shortcut,
        click: () => { register(key); refresh(); }
      })) },
      { label: '划词显示复制按钮', type: 'checkbox', checked: selection.isEnabled(), click: item => {
        enabled = item.checked;
        selection.setEnabled(enabled);
        save();
        refresh();
      } },
      { type: 'separator' },
      { label: '开机启动', visible: !process.windowsStore, type: 'checkbox',
        checked: !process.windowsStore && app.getLoginItemSettings().openAtLogin,
        click: item => { app.setLoginItemSettings({ openAtLogin: item.checked }); refresh(); } },
      { label: '退出 Lasso  ' + app.getVersion(), click: () => app.quit() }
    ]));
  }
  selection.setEnabled(enabled);
  register(shortcut);
  refresh();
  tray.on('click', take);
  app.on('second-instance', () => tray?.popUpContextMenu());
  app.once('will-quit', () => {
    globalShortcut.unregisterAll();
    selection.dispose();
    capture.dispose();
    tray?.destroy();
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('window-all-closed', () => { /* The tray owns the application lifetime. */ });
  void app.whenReady().then(start).catch(error => { console.error(error); app.quit(); });
}
