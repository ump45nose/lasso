import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

// Send AppKit events directly to this process's picker. No global pointer movement,
// Accessibility permission, or test-only entry point in the shipping module.
const driver = `
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#include <node_api.h>
static napi_value send(napi_env env, napi_callback_info info) {
  size_t n=5; napi_value args[5]; double a[5]={};
  napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
  for(size_t i=0;i<n;i++) napi_get_value_double(env,args[i],&a[i]);
  NSWindow *window=[NSApp windowWithWindowNumber:(NSInteger)a[0]];
  NSView *v=window.contentView;
  if(!a[1]){
    // Read the last painted position without asking snapshot() to flush.
    CALayer *loupe=[v valueForKey:@"loupe"];
    CATextLayer *position=(CATextLayer*)loupe.sublayers[4];
    NSString *text=[(NSAttributedString*)position.string string];
    napi_value result; napi_create_string_utf8(env,text.UTF8String,NAPI_AUTO_LENGTH,&result);
    return result;
  }
  if(a[1]==-2){
    napi_value result; napi_get_boolean(env,[v acceptsFirstMouse:nil],&result);
    return result;
  }
  if(a[1]==-1){
    NSEvent *key=[NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
      modifierFlags:NSEventModifierFlagCommand timestamp:0 windowNumber:window.windowNumber
      context:nil characters:@"c" charactersIgnoringModifiers:@"c" isARepeat:NO keyCode:8];
    BOOL handled=[window performKeyEquivalent:key];
    napi_value result; napi_get_boolean(env,handled,&result);
    return result;
  }
  NSPoint point=[v convertPoint:NSMakePoint(a[2],a[3]) toView:nil];
  NSEventType type=(NSEventType)(NSInteger)a[1];
  NSEvent *event=[NSEvent mouseEventWithType:type location:point modifierFlags:0 timestamp:0
    windowNumber:window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:0];
  switch(type){
    case NSEventTypeMouseMoved: [v mouseMoved:event]; break;
    case NSEventTypeLeftMouseDown: [v mouseDown:event]; break;
    case NSEventTypeLeftMouseDragged: [v mouseDragged:event]; break;
    case NSEventTypeLeftMouseUp: [v mouseUp:event]; break;
    default: break;
  }
  if(a[4]) [v layoutSubtreeIfNeeded];
  return nullptr;
}
NAPI_MODULE_INIT(){
  napi_value fn; napi_create_function(env,"send",4,send,nullptr,&fn); return fn;
}`;

if (!process.versions.electron) {
  test('native picker renders selection and samples the latest pointer during rapid drags', {
    skip: process.platform !== 'darwin' || (process.env.LASSO_TEST_DESKTOP !== '1' && 'Displays a real picker. Run npm run test:desktop on an idle Mac.')
  }, () => {
    const tmp = mkdtempSync(resolve('outputs/picker-'));
    const env = { ...process.env, TMPDIR: tmp };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      const headers = [process.env.NODE_INCLUDE_DIR, join(dirname(dirname(realpathSync(process.execPath))), 'include/node'),
        '/opt/homebrew/include/node', '/usr/local/include/node'].find(p => p && existsSync(join(p, 'node_api.h')));
      execFileSync('xcrun', ['clang++', '-x', 'objective-c++', '-fobjc-arc', '-shared', '-undefined', 'dynamic_lookup',
        '-framework', 'Cocoa', '-framework', 'QuartzCore', '-I' + headers, '-', '-o', join(tmp, 'events.node')], { env, input: driver });
      execFileSync(require('electron'), ['--user-data-dir=' + tmp, fileURLToPath(import.meta.url)], { env, stdio: 'inherit', timeout: 30000 });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
} else {
  const { app } = require('electron');
  app.dock.hide();
  app.whenReady().then(checkPicker).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
  });
}

async function checkPicker() {
  const picker = require('../dist/native/capture-native.node');
  const send = require(join(process.env.TMPDIR, 'events.node'));
  const theme = JSON.parse(readFileSync('dist/native/capture-theme.json'));
  const width = 3840, height = 2160;
  const data = Buffer.alloc(width * height * 4, Buffer.from([160, 180, 200, 255]));
  // Asymmetric neighbors catch flipped rows, stale samples and interpolation.
  data.writeUInt32LE(0xff112233, (200 * width + 200) * 4);
  data.writeUInt32LE(0xff22bb44, (199 * width + 200) * 4);
  const frame = picker.createFrame({ width, height, data, logicalWidth: width / 2, logicalHeight: height / 2 });
  const received = [];
  const show = (options = {}) => {
    picker.warmup({ ...theme, ...options }, event => received.push(event));
    picker.show({ frameId: frame.id, session: 'test', mode: 'rect', pointer: { x: 100, y: 100 } });
    return picker.snapshot();
  };
  const pixel = (image, x, y) => {
    const i = (Math.floor(y * 2) * image.width + Math.floor(x * 2)) * 4;
    return [...image.data.subarray(i, i + 3)].reverse();
  };
  const initial = show();
  const event = (type, x, y, layout = false) => send(initial.windowId, type, x, y, +layout);
  const down = 1, up = 2, moved = 5, dragged = 6;
  assert.deepEqual(Object.keys(initial).sort(), [
    'visible', 'focused', 'frameCount', 'windowId', 'session', 'mode', 'selection', 'bounds', 'showCrosshair',
    'crosshairVisible', 'loupeMagnification', 'loupeColorFormat', 'showLoupeGrid', 'loupeGridVisible', 'loupeGrid',
    'loupeGridStep', 'loupeGridOffset', 'loupeGridLineWidth', 'loupeRasterScale', 'color', 'position', 'loupe',
    'colorTextWidth', 'loupePicture', 'loupeCenter', 'colorBounds',
  ].sort());
  assert.equal(initial.color, '#112233');
  assert.equal(send(initial.windowId, -2, 0, 0, 0), true);
  assert.equal(initial.position, 'X 200 · Y 200 px');
  assert.equal(initial.crosshairVisible, 1);
  assert.equal(initial.loupeGridVisible, 1);
  assert.deepEqual(initial.loupeGrid, initial.loupePicture);
  assert.deepEqual(initial.loupe, { x: 124, y: 124, width: 160, height: 200 });
  assert.equal(initial.loupeGridStep, 8);
  assert.equal(initial.loupeGridOffset, 0);
  assert.equal(initial.loupeGridLineWidth, 1 / initial.loupeRasterScale);
  assert.ok(initial.loupeRasterScale >= 2);
  const image = picker.render();
  assert.equal(image.width, width);
  assert.equal(image.height, height);
  const dim = pixel(image, 30, 30);
  assert.ok(dim[0] > 90 && dim[0] < 120, String(dim));
  assert.ok(pixel(image, 100, 40)[0] > dim[0]);
  assert.ok(pixel(image, 40, 100)[0] > dim[0]);
  const { x, y } = initial.loupePicture;
  assert.ok(pixel(image, x + 16, y + 20)[0] > pixel(image, x + 17, y + 20)[0]);
  assert.deepEqual(pixel(image, x + 68, y + 60), [34, 187, 68]);
  assert.deepEqual(pixel(image, x + 68, y + 68), [17, 34, 51]);

  await new Promise(resolve => setTimeout(resolve, 100));
  event(moved, 100, 100, true);
  event(moved, 105, 110);
  assert.equal(send(initial.windowId, 0), initial.position);
  event(moved, 100, 99.5);
  assert.equal(picker.snapshot().color, '#22BB44');
  event(moved, 100, 100);
  picker.update({ session: 'test' });
  assert.equal(send(initial.windowId, 0), initial.position);
  event(down, 150, 160);
  event(dragged, 310, 280);
  const selected = picker.render();
  assert.deepEqual(picker.snapshot().selection, { x: 150, y: 160, width: 160, height: 120 });
  for (const [x, y] of [[120, 190], [350, 170], [220, 70], [210, 340], [120, 160], [120, 281]]) {
    assert.deepEqual(pixel(selected, x, y), dim);
  }
  assert.deepEqual(pixel(selected, 180, 190), [200, 180, 160]);
  assert.deepEqual(pixel(selected, 150, 190), [217, 119, 87]);

  const rss = process.memoryUsage.rss();
  for (const layout of [true, false]) {
    const start = performance.now();
    for (let i = 0; i < 120; i++) event(dragged, 310 + i, 280 + i, layout);
    const position = layout ? send(initial.windowId, 0) : picker.snapshot().position;
    const elapsed = performance.now() - start;
    assert.equal(position, 'X 858 · Y 798 px');
    console.log(`120 drags, ${layout ? 'layout each' : 'batched'}: ${(elapsed / 120).toFixed(4)} ms/event`);
  }
  console.log(`RSS change across 240 drags: ${((process.memoryUsage.rss() - rss) / 1048576).toFixed(2)} MiB`);
  event(dragged, 450, 400);
  event(up, 450, 400);
  assert.deepEqual(picker.snapshot().selection, { x: 150, y: 160, width: 300, height: 240 });
  assert.equal(picker.snapshot().position, 'X 900 · Y 800 px');
  assert.equal(send(initial.windowId, -1, 0, 0, 0), true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(received.some(ev => ev.type === 'copy' && ev.session === 'test'), JSON.stringify(received));
  received.length = 0;
  picker.show({
    frameId: frame.id, session: 'win-test', mode: 'window', pointer: { x: 200, y: 200 },
    windows: [{ id: 42, x: 100, y: 100, width: 300, height: 200 }]
  });
  assert.equal(send(initial.windowId, -1, 0, 0, 0), true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(received.map(ev => ev.type), ['shown', 'window', 'copy']);
  assert.equal(received.find(ev => ev.type === 'window')?.id, 42);
  for (const [step, offset, format, color] of [[4, 2, 'rgb', 'rgb(17, 34, 51)'], [12, 2, 'hsl', 'hsl(210, 50%, 13%)']]) {
    const s = show({ loupeMagnification: step, loupeColorFormat: format });
    assert.equal(s.loupeGridStep, step);
    assert.equal(s.loupeGridOffset, offset);
    assert.equal(s.color, color);
    assert.equal(s.loupeCenter.width, step);
  }
  const hidden = show({ showCrosshair: false, showLoupeGrid: false });
  assert.equal(hidden.crosshairVisible, 0);
  assert.equal(hidden.loupeGridVisible, 0);
  event(moved, 0, 0);
  assert.equal(picker.snapshot().position, 'X 0 · Y 0 px');
  const edge = picker.render();
  const { loupePicture: picture } = picker.snapshot();
  assert.deepEqual(pixel(edge, picture.x + 60, picture.y + 60), [20, 20, 19]);
  assert.deepEqual(pixel(edge, picture.x + 68, picture.y + 68), [200, 180, 160]);
  const next = picker.createFrame({ width: 640, height: 480, data: Buffer.alloc(640 * 480 * 4, Buffer.from([3, 2, 1, 255])) });
  picker.show({ frameId: next.id, session: 'new', mode: 'rect', pointer: { x: 0, y: 0 } });
  assert.equal(picker.snapshot().color, '#010203');
  picker.hide();
  picker.release(next.id);
  picker.release(frame.id);
  assert.equal(picker.snapshot().frameCount, 0);
}
