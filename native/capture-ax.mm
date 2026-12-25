#include <node_api.h>
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <QuartzCore/QuartzCore.h>
#import <Carbon/Carbon.h>
#include <cmath>
#include <algorithm>
#include <time.h>
#include <unordered_map>
#include <vector>
#include <string>

struct CaptureBounds { double x,y,w,h; };
struct Query { napi_async_work work; napi_deferred deferred; int pid; double x,y; std::vector<CaptureBounds> rects; int error=0; bool permission=false; bool granted=false; };
struct BridgeEvent { std::string name; std::string payload; };
struct FinderTrigger { double x, y; bool rightHold; };
struct CopyWatchEvent { bool doubleCopy; double timestamp; };
static constexpr int64_t kLassoCopyEvent = 0x4c4153534f;

@interface SnapPreviewOverlay : NSWindow
@end
@implementation SnapPreviewOverlay
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

struct SnappedOrigin { AXUIElementRef window; NSRect original; NSRect snapped; };
struct DragSnapSession {
  AXUIElementRef window = nullptr;
  NSRect initial = NSZeroRect, original = NSZeroRect, target = NSZeroRect, pendingTarget = NSZeroRect;
  NSPoint down = NSZeroPoint;
  double grabRatioX = 0.5, grabOffsetY = 0;
  int dwellZone = 0;
  bool active = false, canRestore = false, hasTarget = false, dwellArmed = false;
};

static napi_threadsafe_function g_bridge_tsfn = nullptr;
static id g_present_obs = nil;
static id g_dismiss_obs = nil;
static id g_prefs_obs = nil;
static napi_threadsafe_function g_finder_tsfn = nullptr;
static id g_finder_monitor = nil;
static dispatch_source_t g_finder_timer = nil;
static NSPoint g_finder_down;
static bool g_finder_middle_enabled = true;
static bool g_finder_right_hold_enabled = true;
static napi_threadsafe_function g_copy_tsfn = nullptr;
static id g_copy_monitor = nil;
static double g_last_copy_time = -1;
static id g_drag_snap_monitor = nil;
static dispatch_source_t g_snap_dwell_timer = nil;
static int g_snap_dwell_ms = 250;
static SnapPreviewOverlay* g_snap_preview = nil;
static DragSnapSession g_drag_snap;
static std::vector<SnappedOrigin> g_snapped_origins;
static napi_threadsafe_function g_fullscreen_tsfn = nullptr;
static id g_fullscreen_space_obs = nil;
static id g_fullscreen_app_obs = nil;
static id g_fullscreen_screen_obs = nil;
static dispatch_source_t g_fullscreen_timer = nil;
static int g_last_fullscreen_state = -1;
static int g_fullscreen_exit_streak = 0;
static napi_threadsafe_function g_outside_click_tsfn = nullptr;
static id g_outside_global_monitor = nil;
static id g_outside_local_monitor = nil;
static __weak NSWindow* g_outside_click_window = nil;

static void onMain(void (^block)(void));

static napi_value number(napi_env e,double n){napi_value v;napi_create_double(e,n,&v);return v;}
static void prop(napi_env e,napi_value o,const char*k,double n){napi_set_named_property(e,o,k,number(e,n));}

static void execute(napi_env,void* data){@autoreleasepool {
 auto*q=(Query*)data;if(q->permission){q->granted=CGPreflightScreenCaptureAccess()||CGRequestScreenCaptureAccess();return;}AXUIElementRef app=AXUIElementCreateApplication(q->pid);AXUIElementSetMessagingTimeout(app,0.06);
 // Chromium exposes its document containers only after accessibility is enabled.
 AXUIElementSetAttributeValue(app,CFSTR("AXManualAccessibility"),kCFBooleanTrue);
 AXUIElementRef element=nullptr;AXError err=AXUIElementCopyElementAtPosition(app,q->x,q->y,&element);q->error=err;
 for(int depth=0;element&&depth<10;depth++){
  AXUIElementSetMessagingTimeout(element,0.04);CFTypeRef pos=nullptr,size=nullptr;
  if(AXUIElementCopyAttributeValue(element,kAXPositionAttribute,&pos)==kAXErrorSuccess&&AXUIElementCopyAttributeValue(element,kAXSizeAttribute,&size)==kAXErrorSuccess&&CFGetTypeID(pos)==AXValueGetTypeID()&&CFGetTypeID(size)==AXValueGetTypeID()){
   CGPoint p;CGSize s;if(AXValueGetValue((AXValueRef)pos,(AXValueType)kAXValueCGPointType,&p)&&AXValueGetValue((AXValueRef)size,(AXValueType)kAXValueCGSizeType,&s)&&s.width>=12&&s.height>=12)q->rects.push_back({p.x,p.y,s.width,s.height});
  }
  if(pos)CFRelease(pos);if(size)CFRelease(size);CFTypeRef parent=nullptr;AXUIElementCopyAttributeValue(element,kAXParentAttribute,&parent);CFRelease(element);element=(AXUIElementRef)parent;
 }if(element)CFRelease(element);CFRelease(app);
}}

static void complete(napi_env e,napi_status status,void*data){auto*q=(Query*)data;if(q->permission){napi_value result;napi_get_boolean(e,q->granted,&result);napi_resolve_deferred(e,q->deferred,result);napi_delete_async_work(e,q->work);delete q;return;}napi_value out,arr;napi_create_object(e,&out);napi_create_array(e,&arr);for(size_t i=0;i<q->rects.size();i++){auto r=q->rects[i];napi_value o;napi_create_object(e,&o);prop(e,o,"x",r.x);prop(e,o,"y",r.y);prop(e,o,"width",r.w);prop(e,o,"height",r.h);napi_set_element(e,arr,i,o);}napi_set_named_property(e,out,"rects",arr);prop(e,out,"error",q->error);napi_resolve_deferred(e,q->deferred,out);napi_delete_async_work(e,q->work);delete q;}

static napi_value query(napi_env e,napi_callback_info info){size_t n=3;napi_value args[3];napi_get_cb_info(e,info,&n,args,nullptr,nullptr);auto*q=new Query();if(n!=3||napi_get_value_int32(e,args[0],&q->pid)!=napi_ok||napi_get_value_double(e,args[1],&q->x)!=napi_ok||napi_get_value_double(e,args[2],&q->y)!=napi_ok){delete q;napi_throw_type_error(e,nullptr,"pid, x and y required");return nullptr;}napi_value promise,name;napi_create_promise(e,&q->deferred,&promise);napi_create_string_utf8(e,"capture-ax",NAPI_AUTO_LENGTH,&name);napi_create_async_work(e,nullptr,name,execute,complete,q,&q->work);napi_queue_async_work(e,q->work);return promise;}

static napi_value windows(napi_env e,napi_callback_info){@autoreleasepool {napi_value arr;napi_create_array(e,&arr);NSArray* list=CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly|kCGWindowListExcludeDesktopElements,kCGNullWindowID));NSMutableDictionary<NSNumber*,NSString*>* bundles=[NSMutableDictionary dictionary];uint32_t idx=0;for(NSDictionary*w in list){if([w[(id)kCGWindowOwnerPID] intValue]==getpid()||[w[(id)kCGWindowLayer] intValue]!=0)continue;CGRect r;CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)w[(id)kCGWindowBounds],&r);if(r.size.width<40||r.size.height<30)continue;NSNumber* pid=w[(id)kCGWindowOwnerPID];NSString* bundle=bundles[pid];if(!bundle){bundle=[NSRunningApplication runningApplicationWithProcessIdentifier:pid.intValue].bundleIdentifier?:@"";bundles[pid]=bundle;}napi_value o,b;napi_create_object(e,&o);prop(e,o,"x",r.origin.x);prop(e,o,"y",r.origin.y);prop(e,o,"width",r.size.width);prop(e,o,"height",r.size.height);prop(e,o,"pid",[w[(id)kCGWindowOwnerPID] intValue]);prop(e,o,"id",[w[(id)kCGWindowNumber] intValue]);napi_create_string_utf8(e,bundle.UTF8String,NAPI_AUTO_LENGTH,&b);napi_set_named_property(e,o,"bundleId",b);napi_set_element(e,arr,idx++,o);}return arr;}}

static napi_value windowOnScreen(napi_env e,napi_callback_info info){size_t n=1;napi_value args[1];napi_get_cb_info(e,info,&n,args,nullptr,nullptr);uint32_t windowId;if(n!=1||napi_get_value_uint32(e,args[0],&windowId)!=napi_ok){napi_throw_type_error(e,nullptr,"window id required");return nullptr;}bool onscreen;@autoreleasepool {NSArray* list=CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,windowId));NSDictionary* w=list.firstObject;onscreen=[w[(id)kCGWindowIsOnscreen] boolValue];}napi_value result;napi_get_boolean(e,onscreen,&result);return result;}

static napi_value requestScreen(napi_env e,napi_callback_info){auto*q=new Query();q->permission=true;napi_value promise,name;napi_create_promise(e,&q->deferred,&promise);napi_create_string_utf8(e,"capture-permission",NAPI_AUTO_LENGTH,&name);napi_create_async_work(e,nullptr,name,execute,complete,q,&q->work);napi_queue_async_work(e,q->work);return promise;}

/** Synthesizes Cmd+V to replace the active selection in the frontmost application. */
static napi_value paste(napi_env e, napi_callback_info) {
  @autoreleasepool {
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    CGEventRef down = CGEventCreateKeyboardEvent(source, (CGKeyCode)9, true); // 'v'
    CGEventRef up = CGEventCreateKeyboardEvent(source, (CGKeyCode)9, false);
    CGEventSetFlags(down, kCGEventFlagMaskCommand);
    CGEventSetFlags(up, kCGEventFlagMaskCommand);
    CGEventPost(kCGHIDEventTap, down);
    CGEventPost(kCGHIDEventTap, up);
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    if (source) CFRelease(source);
  }
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static napi_value pasteboardMeta(napi_env e, napi_callback_info) {
  napi_value result, concealed, transient;
  napi_create_object(e, &result);
  @autoreleasepool {
    NSPasteboard* board = NSPasteboard.generalPasteboard;
    NSArray<NSPasteboardType>* types = board.types;
    bool isConcealed = [types containsObject:@"org.nspasteboard.ConcealedType"];
    bool isTransient = [types containsObject:@"org.nspasteboard.TransientType"] ||
      [types containsObject:@"org.nspasteboard.AutoGeneratedType"];
    prop(e, result, "changeCount", board.changeCount);
    napi_get_boolean(e, isConcealed, &concealed);
    napi_set_named_property(e, result, "concealed", concealed);
    napi_get_boolean(e, isTransient, &transient);
    napi_set_named_property(e, result, "transient", transient);
  }
  return result;
}

static napi_value pasteToProcess(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1], result;
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  int32_t pid = 0;
  if (n != 1 || napi_get_value_int32(e, args[0], &pid) != napi_ok || pid <= 0) {
    napi_throw_type_error(e, nullptr, "positive process id required");
    return nullptr;
  }
  __block bool activated = false;
  onMain(^{
    NSRunningApplication* app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    activated = app && !app.terminated && [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
    if (!activated) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
      if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != pid) return;
      CGEventRef down = CGEventCreateKeyboardEvent(nullptr, 9, true);
      CGEventRef up = CGEventCreateKeyboardEvent(nullptr, 9, false);
      if (down && up) {
        CGEventSetFlags(down, kCGEventFlagMaskCommand);
        CGEventSetFlags(up, kCGEventFlagMaskCommand);
        CGEventPost(kCGHIDEventTap, down);
        CGEventPost(kCGHIDEventTap, up);
      }
      if (down) CFRelease(down);
      if (up) CFRelease(up);
    });
  });
  napi_get_boolean(e, activated, &result);
  return result;
}

static napi_value activateProcess(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1], result;
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  int32_t pid = 0;
  bool ok = false;
  if (n == 1 && napi_get_value_int32(e, args[0], &pid) == napi_ok && pid > 0 && pid != getpid()) {
    __block bool activated = false;
    onMain(^{
      NSRunningApplication* app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
      activated = app && !app.terminated && [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
    });
    ok = activated;
  }
  napi_get_boolean(e, ok, &result);
  return result;
}

struct SelectionSource {
  std::string token;
  pid_t pid = 0;
  AXUIElementRef element = nullptr, window = nullptr;
  CFStringRef text = nullptr, before = nullptr, after = nullptr, replacement = nullptr;
  CFRange range = CFRangeMake(0, 0);
  CFIndex documentLength = -1;
  bool attempted = false;
};
static std::vector<SelectionSource> g_selection_sources;
static uint64_t g_selection_sequence = 0;
static constexpr CFIndex kSelectionContextLimit = 32;

static void releaseSelectionSource(SelectionSource& source) {
  if (source.element) CFRelease(source.element);
  if (source.window) CFRelease(source.window);
  if (source.text) CFRelease(source.text);
  if (source.before) CFRelease(source.before);
  if (source.after) CFRelease(source.after);
  if (source.replacement) CFRelease(source.replacement);
}

static CFStringRef selectionRangeText(AXUIElementRef element, CFRange range) {
  if (range.location < 0 || range.length < 0) return nullptr;
  if (!range.length) return CFStringCreateCopy(kCFAllocatorDefault, CFSTR(""));
  AXValueRef parameter = AXValueCreate((AXValueType)kAXValueCFRangeType, &range);
  CFTypeRef value = nullptr;
  AXError error = AXUIElementCopyParameterizedAttributeValue(element, kAXStringForRangeParameterizedAttribute, parameter, &value);
  CFRelease(parameter);
  if (error == kAXErrorSuccess && value && CFGetTypeID(value) == CFStringGetTypeID()) return (CFStringRef)value;
  if (value) CFRelease(value);
  return nullptr;
}

static CFIndex selectionDocumentLength(AXUIElementRef element) {
  CFTypeRef value = nullptr;
  CFIndex length = -1;
  if (AXUIElementCopyAttributeValue(element, kAXNumberOfCharactersAttribute, &value) == kAXErrorSuccess && value && CFGetTypeID(value) == CFNumberGetTypeID()) {
    CFNumberGetValue((CFNumberRef)value, kCFNumberCFIndexType, &length);
  }
  if (value) CFRelease(value);
  return length;
}

static void captureSelectionContext(SelectionSource& source) {
  const CFIndex length = selectionDocumentLength(source.element);
  const CFRange range = source.range;
  if (length < 0 || range.location < 0 || range.length < 0 || range.location > length || range.length > length - range.location) return;
  const CFIndex before = std::min(kSelectionContextLimit, range.location);
  const CFIndex after = std::min(kSelectionContextLimit, length - range.location - range.length);
  source.before = selectionRangeText(source.element, CFRangeMake(range.location - before, before));
  source.after = selectionRangeText(source.element, CFRangeMake(range.location + range.length, after));
  if (source.before && source.after) source.documentLength = length;
}

static bool readSelectionSource(pid_t pid, SelectionSource& out) {
  if (!AXIsProcessTrusted() || pid <= 0 || pid == getpid() ||
      NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != pid) return false;
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  AXUIElementSetMessagingTimeout(app, 0.08f);
  CFTypeRef element = nullptr, window = nullptr, text = nullptr, range = nullptr;
  bool ok = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute, &element) == kAXErrorSuccess && element &&
    CFGetTypeID(element) == AXUIElementGetTypeID() &&
    AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute, &window) == kAXErrorSuccess && window &&
    CFGetTypeID(window) == AXUIElementGetTypeID();
  if (ok) {
    AXUIElementSetMessagingTimeout((AXUIElementRef)element, 0.08f);
    ok = AXUIElementCopyAttributeValue((AXUIElementRef)element, kAXSelectedTextAttribute, &text) == kAXErrorSuccess && text &&
      CFGetTypeID(text) == CFStringGetTypeID() && CFStringGetLength((CFStringRef)text) > 0 &&
      AXUIElementCopyAttributeValue((AXUIElementRef)element, kAXSelectedTextRangeAttribute, &range) == kAXErrorSuccess && range &&
      CFGetTypeID(range) == AXValueGetTypeID() &&
      AXValueGetValue((AXValueRef)range, (AXValueType)kAXValueCFRangeType, &out.range) && out.range.length > 0;
  }
  if (ok) {
    out.pid = pid;
    out.element = (AXUIElementRef)element;
    out.window = (AXUIElementRef)window;
    out.text = (CFStringRef)text;
    captureSelectionContext(out);
  } else {
    if (element) CFRelease(element);
    if (window) CFRelease(window);
    if (text) CFRelease(text);
  }
  if (range) CFRelease(range);
  CFRelease(app);
  return ok;
}

static napi_value captureSelectionSource(napi_env e, napi_callback_info info) {
  size_t count = 1;
  napi_value args[1], result;
  napi_get_cb_info(e, info, &count, args, nullptr, nullptr);
  napi_get_null(e, &result);
  int32_t pid = 0;
  if (count != 1 || napi_get_value_int32(e, args[0], &pid) != napi_ok) return result;
  @autoreleasepool {
    SelectionSource source;
    if (!readSelectionSource(pid, source)) return result;
    source.token = std::to_string(++g_selection_sequence);
    if (g_selection_sources.size() >= 32) {
      releaseSelectionSource(g_selection_sources.front());
      g_selection_sources.erase(g_selection_sources.begin());
    }
    g_selection_sources.push_back(source);
    napi_create_object(e, &result);
    napi_value token, text;
    napi_create_string_utf8(e, source.token.c_str(), NAPI_AUTO_LENGTH, &token);
    NSString* value = (__bridge NSString*)source.text;
    napi_create_string_utf8(e, value.UTF8String, NAPI_AUTO_LENGTH, &text);
    napi_set_named_property(e, result, "token", token);
    napi_set_named_property(e, result, "text", text);
  }
  return result;
}

static napi_value selectionStatusValue(napi_env e, const char* status) {
  napi_value result;
  napi_create_string_utf8(e, status, NAPI_AUTO_LENGTH, &result);
  return result;
}

static SelectionSource* selectionSourceArgument(napi_env e, napi_value pidValue, napi_value tokenValue) {
  int32_t pid = 0;
  char token[64] = {};
  size_t length = 0;
  if (napi_get_value_int32(e, pidValue, &pid) != napi_ok ||
      napi_get_value_string_utf8(e, tokenValue, token, sizeof(token), &length) != napi_ok || length >= sizeof(token) - 1) return nullptr;
  auto found = std::find_if(g_selection_sources.begin(), g_selection_sources.end(), [&](const SelectionSource& item) { return item.pid == pid && item.token == token; });
  return found == g_selection_sources.end() ? nullptr : &*found;
}

static bool sameSelectionSource(const SelectionSource& saved, const SelectionSource& current) {
  return CFEqual(saved.window, current.window) && CFEqual(saved.element, current.element) && CFEqual(saved.text, current.text) &&
    saved.range.location == current.range.location && saved.range.length == current.range.length &&
    saved.documentLength >= 0 && saved.documentLength == current.documentLength &&
    saved.before && current.before && CFEqual(saved.before, current.before) &&
    saved.after && current.after && CFEqual(saved.after, current.after);
}

/** Read only the replacement range and at most 32 UTF-16 units on each side. */
static const char* readSelectionReplacementStatus(SelectionSource& source) {
  if (!source.attempted || !source.replacement || source.documentLength < 0 || !source.before || !source.after) return "unavailable";
  const CFIndex replacementLength = CFStringGetLength(source.replacement);
  const CFIndex expectedLength = source.documentLength - source.range.length + replacementLength;
  const CFIndex length = selectionDocumentLength(source.element);
  if (length < 0) return "unavailable";
  const CFIndex beforeLength = CFStringGetLength(source.before), afterLength = CFStringGetLength(source.after);
  CFStringRef before = selectionRangeText(source.element, CFRangeMake(source.range.location - beforeLength, beforeLength));
  CFStringRef replacement = selectionRangeText(source.element, CFRangeMake(source.range.location, replacementLength));
  CFStringRef after = selectionRangeText(source.element, CFRangeMake(source.range.location + replacementLength, afterLength));
  const bool replaced = length == expectedLength && before && replacement && after &&
    CFEqual(before, source.before) && CFEqual(replacement, source.replacement) && CFEqual(after, source.after);
  if (before) CFRelease(before);
  if (replacement) CFRelease(replacement);
  if (after) CFRelease(after);
  if (replaced) return "replaced";
  return length == source.documentLength ? "pending" : "changed";
}

static napi_value selectionReplacementStatus(napi_env e, napi_callback_info info) {
  size_t count = 2;
  napi_value args[2];
  napi_get_cb_info(e, info, &count, args, nullptr, nullptr);
  SelectionSource* source = count == 2 ? selectionSourceArgument(e, args[0], args[1]) : nullptr;
  return selectionStatusValue(e, source ? readSelectionReplacementStatus(*source) : "unavailable");
}

/** A single AX write to the original selected range. No keyboard or clipboard fallback. */
static napi_value replaceSelectionText(napi_env e, napi_callback_info info) {
  size_t count = 3, textLength = 0;
  napi_value args[3];
  napi_get_cb_info(e, info, &count, args, nullptr, nullptr);
  SelectionSource* source = count == 3 ? selectionSourceArgument(e, args[0], args[1]) : nullptr;
  if (!source) return selectionStatusValue(e, "stale");
  if (source->attempted) return selectionStatusValue(e, "attempted");
  if (source->documentLength < 0 || !source->before || !source->after) return selectionStatusValue(e, "unsupported");
  Boolean writable = false;
  if (AXUIElementIsAttributeSettable(source->element, kAXSelectedTextAttribute, &writable) != kAXErrorSuccess || !writable) return selectionStatusValue(e, "unsupported");
  if (napi_get_value_string_utf8(e, args[2], nullptr, 0, &textLength) != napi_ok || !textLength || textLength > 4000000) return selectionStatusValue(e, "unsupported");
  std::string text(textLength + 1, '\0');
  napi_get_value_string_utf8(e, args[2], text.data(), text.size(), &textLength);
  CFStringRef replacement = CFStringCreateWithBytes(kCFAllocatorDefault, (const UInt8*)text.data(), textLength, kCFStringEncodingUTF8, false);
  if (!replacement) return selectionStatusValue(e, "unsupported");
  SelectionSource current;
  const bool read = readSelectionSource(source->pid, current);
  const bool matches = read && sameSelectionSource(*source, current);
  if (read) releaseSelectionSource(current);
  if (!matches) { CFRelease(replacement); return selectionStatusValue(e, "stale"); }
  source->replacement = replacement;
  source->attempted = true;
  // Even an AX error may arrive after a write; never retry the write automatically.
  AXUIElementSetAttributeValue(source->element, kAXSelectedTextAttribute, replacement);
  return selectionStatusValue(e, readSelectionReplacementStatus(*source));
}

static napi_value pasteboardRich(napi_env e, napi_callback_info) {
  napi_value result, textVal, htmlVal;
  napi_create_object(e, &result);
  std::string text, html;
  @autoreleasepool {
    NSPasteboard* board = NSPasteboard.generalPasteboard;
    NSString* plain = [board stringForType:NSPasteboardTypeString];
    NSString* rich = [board stringForType:NSPasteboardTypeHTML];
    if (plain) text = plain.UTF8String;
    if (rich) html = rich.UTF8String;
  }
  napi_create_string_utf8(e, text.c_str(), text.size(), &textVal);
  napi_create_string_utf8(e, html.c_str(), html.size(), &htmlVal);
  napi_set_named_property(e, result, "text", textVal);
  napi_set_named_property(e, result, "html", htmlVal);
  return result;
}

static bool pressCopyMenuItem(pid_t pid) {
  if (!AXIsProcessTrusted()) return false;
  AXUIElementRef appRef = AXUIElementCreateApplication(pid);
  if (!appRef) return false;
  AXUIElementSetMessagingTimeout(appRef, 0.12f);
  bool pressed = false;
  CFTypeRef menuBarRef = nullptr;
  if (AXUIElementCopyAttributeValue(appRef, kAXMenuBarAttribute, &menuBarRef) == kAXErrorSuccess && menuBarRef) {
    AXUIElementSetMessagingTimeout((AXUIElementRef)menuBarRef, 0.08f);
    CFTypeRef menusRef = nullptr;
    if (AXUIElementCopyAttributeValue((AXUIElementRef)menuBarRef, kAXChildrenAttribute, &menusRef) == kAXErrorSuccess && menusRef) {
      for (id menuBarItem in (__bridge NSArray*)menusRef) {
        AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)menuBarItem, 0.08f);
        CFTypeRef subMenusRef = nullptr;
        if (AXUIElementCopyAttributeValue((__bridge AXUIElementRef)menuBarItem, kAXChildrenAttribute, &subMenusRef) != kAXErrorSuccess || !subMenusRef) continue;
        for (id subMenu in (__bridge NSArray*)subMenusRef) {
          AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)subMenu, 0.08f);
          CFTypeRef itemsRef = nullptr;
          if (AXUIElementCopyAttributeValue((__bridge AXUIElementRef)subMenu, kAXChildrenAttribute, &itemsRef) != kAXErrorSuccess || !itemsRef) continue;
          for (id itemObj in (__bridge NSArray*)itemsRef) {
            AXUIElementRef item = (__bridge AXUIElementRef)itemObj;
            AXUIElementSetMessagingTimeout(item, 0.08f);
            CFTypeRef cmdRef = nullptr;
            if (AXUIElementCopyAttributeValue(item, kAXMenuItemCmdCharAttribute, &cmdRef) == kAXErrorSuccess && cmdRef) {
              bool isC = CFGetTypeID(cmdRef) == CFStringGetTypeID() &&
                [(__bridge NSString*)cmdRef caseInsensitiveCompare:@"C"] == NSOrderedSame;
              CFRelease(cmdRef);
              if (isC) {
                int mods = 0;
                CFTypeRef modRef = nullptr;
                if (AXUIElementCopyAttributeValue(item, kAXMenuItemCmdModifiersAttribute, &modRef) == kAXErrorSuccess && modRef) {
                  if (CFGetTypeID(modRef) == CFNumberGetTypeID()) {
                    CFNumberGetValue((CFNumberRef)modRef, kCFNumberIntType, &mods);
                  }
                  CFRelease(modRef);
                }
                if (mods == 0) {
                  bool enabled = true;
                  CFTypeRef enRef = nullptr;
                  if (AXUIElementCopyAttributeValue(item, kAXEnabledAttribute, &enRef) == kAXErrorSuccess && enRef) {
                    if (CFGetTypeID(enRef) == CFBooleanGetTypeID()) enabled = CFBooleanGetValue((CFBooleanRef)enRef);
                    CFRelease(enRef);
                  }
                  if (enabled && AXUIElementPerformAction(item, kAXPressAction) == kAXErrorSuccess) {
                    pressed = true;
                    break;
                  }
                }
              }
            }
          }
          CFRelease(itemsRef);
          if (pressed) break;
        }
        CFRelease(subMenusRef);
        if (pressed) break;
      }
      CFRelease(menusRef);
    }
    CFRelease(menuBarRef);
  }
  CFRelease(appRef);
  return pressed;
}

static napi_value copySelectionToProcess(napi_env e, napi_callback_info info) {
  size_t n = 2;
  napi_value args[2], result;
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  int32_t pid = 0;
  bool forceKey = false;
  if (n >= 2) {
    bool flag = false;
    if (napi_get_value_bool(e, args[1], &flag) == napi_ok) forceKey = flag;
  }
  bool sent = false;
  if (n >= 1 && napi_get_value_int32(e, args[0], &pid) == napi_ok && pid > 0 && pid != getpid()) {
    @autoreleasepool {
      if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == pid) {
        if (!forceKey && pressCopyMenuItem((pid_t)pid)) {
          sent = true;
        } else {
          // Use a private event source so physically held shortcut modifiers (e.g. Option during Alt+S) do not contaminate Cmd+C.
          CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
          CGEventRef down = CGEventCreateKeyboardEvent(source, 8, true); // Cmd+C
          CGEventRef up = CGEventCreateKeyboardEvent(source, 8, false);
          if (down && up) {
            CGEventSetFlags(down, kCGEventFlagMaskCommand);
            CGEventSetFlags(up, kCGEventFlagMaskCommand);
            CGEventSetIntegerValueField(down, kCGEventSourceUserData, kLassoCopyEvent);
            CGEventSetIntegerValueField(up, kCGEventSourceUserData, kLassoCopyEvent);
            CGEventPost(kCGHIDEventTap, down);
            usleep(12000);
            CGEventPost(kCGHIDEventTap, up);
            sent = true;
          }
          if (down) CFRelease(down);
          if (up) CFRelease(up);
          if (source) CFRelease(source);
        }
      }
    }
  }
  napi_get_boolean(e, sent, &result);
  return result;
}

static void callBridgeJS(napi_env env, napi_value cb, void*, void* data) {
  auto* ev = (BridgeEvent*)data;
  if (env && cb) {
    napi_value obj, nameVal, payloadVal;
    napi_create_object(env, &obj);
    napi_create_string_utf8(env, ev->name.c_str(), NAPI_AUTO_LENGTH, &nameVal);
    napi_create_string_utf8(env, ev->payload.c_str(), NAPI_AUTO_LENGTH, &payloadVal);
    napi_set_named_property(env, obj, "name", nameVal);
    napi_set_named_property(env, obj, "payload", payloadVal);
    napi_value recv;
    napi_get_undefined(env, &recv);
    napi_call_function(env, recv, cb, 1, &obj, nullptr);
  }
  delete ev;
}

static void stopBridgeMonitoring() {
  onMain(^{
    NSDistributedNotificationCenter* center = [NSDistributedNotificationCenter defaultCenter];
    if (g_present_obs) [center removeObserver:g_present_obs];
    if (g_dismiss_obs) [center removeObserver:g_dismiss_obs];
    if (g_prefs_obs) [center removeObserver:g_prefs_obs];
    g_present_obs = g_dismiss_obs = g_prefs_obs = nil;
    if (g_bridge_tsfn) napi_release_threadsafe_function(g_bridge_tsfn, napi_tsfn_abort);
    g_bridge_tsfn = nullptr;
  });
}

static napi_value startBridge(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  napi_valuetype type;
  if (n != 1 || napi_typeof(e, args[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(e, nullptr, "bridge callback required");
    return nullptr;
  }
  stopBridgeMonitoring();
  napi_value name;
  napi_create_string_utf8(e, "lasso-nook-bridge", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                    callBridgeJS, &g_bridge_tsfn) != napi_ok) {
    napi_throw_error(e, nullptr, "Could not create bridge callback");
    return nullptr;
  }
  napi_unref_threadsafe_function(e, g_bridge_tsfn);

  onMain(^{
    NSDistributedNotificationCenter* center = [NSDistributedNotificationCenter defaultCenter];
    auto handler = ^(NSNotification* note) {
      if (!g_bridge_tsfn) return;
      NSString* json = note.userInfo[@"payload"] ?: (([note.object isKindOfClass:[NSString class]]) ? (NSString*)note.object : @"{}");
      auto* ev = new BridgeEvent{ std::string(note.name.UTF8String), std::string(json.UTF8String) };
      if (napi_call_threadsafe_function(g_bridge_tsfn, ev, napi_tsfn_nonblocking) != napi_ok) delete ev;
    };
    g_present_obs = [center addObserverForName:@"com.lasso.island.present" object:nil queue:[NSOperationQueue mainQueue] usingBlock:handler];
    g_dismiss_obs = [center addObserverForName:@"com.lasso.island.dismiss" object:nil queue:[NSOperationQueue mainQueue] usingBlock:handler];
    g_prefs_obs = [center addObserverForName:@"com.lasso.island.prefs" object:nil queue:[NSOperationQueue mainQueue] usingBlock:handler];
  });
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static napi_value stopBridge(napi_env e, napi_callback_info) {
  stopBridgeMonitoring();
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value postBridge(napi_env e, napi_callback_info info) {
  size_t n = 2;
  napi_value args[2];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  if (n >= 2) {
    char nameBuf[256] = {0};
    size_t payloadLen = 0;
    napi_get_value_string_utf8(e, args[0], nameBuf, sizeof(nameBuf), nullptr);
    napi_get_value_string_utf8(e, args[1], nullptr, 0, &payloadLen);
    std::string payload(payloadLen, '\0');
    napi_get_value_string_utf8(e, args[1], &payload[0], payloadLen + 1, nullptr);
    @autoreleasepool {
      NSString* nsName = [NSString stringWithUTF8String:nameBuf];
      NSString* nsPayload = [NSString stringWithUTF8String:payload.c_str()];
      [[NSDistributedNotificationCenter defaultCenter] postNotificationName:nsName
                                                                     object:nil
                                                                   userInfo:@{ @"payload": nsPayload ?: @"{}" }
                                                         deliverImmediately:YES];
    }
  }
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static double primaryScreenTop() {
  NSScreen* first = NSScreen.screens.firstObject;
  return first ? NSMaxY(first.frame) : 0.0;
}

static NSRect axRectFromCocoaRect(NSRect rect) {
  return NSMakeRect(rect.origin.x, primaryScreenTop() - NSMaxY(rect), rect.size.width, rect.size.height);
}

static bool axVisibleForTarget(double x, double y, double w, double h, NSRect* outVisible) {
  double cx = x + w * 0.5, cy = y + h * 0.5;
  NSScreen* best = nil;
  double bestDist = 1e18;
  for (NSScreen* screen in NSScreen.screens) {
    NSRect axFrame = axRectFromCocoaRect(screen.frame);
    if (cx >= NSMinX(axFrame) && cx <= NSMaxX(axFrame) && cy >= NSMinY(axFrame) && cy <= NSMaxY(axFrame)) {
      best = screen;
      break;
    }
    double dx = cx < NSMinX(axFrame) ? NSMinX(axFrame) - cx : (cx > NSMaxX(axFrame) ? cx - NSMaxX(axFrame) : 0.0);
    double dy = cy < NSMinY(axFrame) ? NSMinY(axFrame) - cy : (cy > NSMaxY(axFrame) ? cy - NSMaxY(axFrame) : 0.0);
    double d = dx * dx + dy * dy;
    if (d < bestDist) { bestDist = d; best = screen; }
  }
  if (!best) return false;
  *outVisible = axRectFromCocoaRect(best.visibleFrame);
  return true;
}

static bool axActualWindowRect(AXUIElementRef window, NSRect* rect) {
  CFTypeRef position = nullptr, size = nullptr;
  CGPoint point = CGPointZero;
  CGSize dimensions = CGSizeZero;
  bool ok = AXUIElementCopyAttributeValue(window, kAXPositionAttribute, &position) == kAXErrorSuccess &&
    AXUIElementCopyAttributeValue(window, kAXSizeAttribute, &size) == kAXErrorSuccess && position && size &&
    CFGetTypeID(position) == AXValueGetTypeID() && CFGetTypeID(size) == AXValueGetTypeID() &&
    AXValueGetValue((AXValueRef)position, kAXValueTypeCGPoint, &point) &&
    AXValueGetValue((AXValueRef)size, kAXValueTypeCGSize, &dimensions) &&
    std::isfinite(point.x) && std::isfinite(point.y) && std::isfinite(dimensions.width) &&
    std::isfinite(dimensions.height) && dimensions.width > 0 && dimensions.height > 0;
  if (position) CFRelease(position);
  if (size) CFRelease(size);
  if (ok) *rect = NSMakeRect(point.x, point.y, dimensions.width, dimensions.height);
  return ok;
}

static bool setAxWindowRect(AXUIElementRef win, double x, double y, double w, double h) {
  if (!win) return false;
  CGPoint pt = CGPointMake(x, y);
  CGSize sz = CGSizeMake(w, h);
  AXValueRef posVal = AXValueCreate(kAXValueTypeCGPoint, &pt);
  AXValueRef sizeVal = AXValueCreate(kAXValueTypeCGSize, &sz);
  AXError e1 = AXUIElementSetAttributeValue(win, kAXPositionAttribute, posVal);
  AXError e2 = AXUIElementSetAttributeValue(win, kAXSizeAttribute, sizeVal);
  // Set position a second time in case resizing across displays clamped origin first
  AXUIElementSetAttributeValue(win, kAXPositionAttribute, posVal);
  if (posVal) CFRelease(posVal);
  if (sizeVal) CFRelease(sizeVal);
  bool ok = (e1 == kAXErrorSuccess || e2 == kAXErrorSuccess);
  // Clamp inward if window enforced a minimum width/height so it never hides behind Dock or menu bar.
  NSRect axVisible = NSZeroRect, actual = NSZeroRect;
  if (ok && axVisibleForTarget(x, y, w, h, &axVisible) && axActualWindowRect(win, &actual)) {
    double padX = (x >= NSMinX(axVisible) + 6.0 && x + w <= NSMaxX(axVisible) - 6.0) ? 8.0 : 0.0;
    double padY = (y >= NSMinY(axVisible) + 6.0 && y + h <= NSMaxY(axVisible) - 6.0) ? 8.0 : 0.0;
    double leftLimit = NSMinX(axVisible) + padX;
    double rightLimit = NSMaxX(axVisible) - padX;
    double topLimit = NSMinY(axVisible) + padY;
    double bottomLimit = NSMaxY(axVisible) - padY;
    double clampedX = actual.origin.x;
    double clampedY = actual.origin.y;
    if (clampedX + actual.size.width > rightLimit) clampedX = std::max(leftLimit, rightLimit - actual.size.width);
    if (clampedX < leftLimit) clampedX = leftLimit;
    if (clampedY + actual.size.height > bottomLimit) clampedY = std::max(topLimit, bottomLimit - actual.size.height);
    if (clampedY < topLimit) clampedY = topLimit;
    if (std::abs(clampedX - actual.origin.x) >= 1.0 || std::abs(clampedY - actual.origin.y) >= 1.0) {
      CGPoint fixedPt = CGPointMake(clampedX, clampedY);
      AXValueRef fixedPos = AXValueCreate(kAXValueTypeCGPoint, &fixedPt);
      if (fixedPos) {
        AXUIElementSetAttributeValue(win, kAXPositionAttribute, fixedPos);
        CFRelease(fixedPos);
      }
    }
  }
  return ok;
}

static AXUIElementRef copyFrontWindow() {
  if (!AXIsProcessTrusted()) return nullptr;
  NSRunningApplication* app = NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!app || app.processIdentifier <= 0 || app.processIdentifier == getpid()) return nullptr;
  AXUIElementRef appRef = AXUIElementCreateApplication(app.processIdentifier);
  AXUIElementSetMessagingTimeout(appRef, 0.2);
  CFTypeRef win = nullptr;
  AXError error = AXUIElementCopyAttributeValue(appRef, kAXFocusedWindowAttribute, &win);
  if ((error != kAXErrorSuccess || !win) &&
      AXUIElementCopyAttributeValue(appRef, kAXMainWindowAttribute, &win) != kAXErrorSuccess) {
    win = nullptr;
  }
  CFRelease(appRef);
  if (!win) return nullptr;
  if (CFGetTypeID(win) != AXUIElementGetTypeID()) { CFRelease(win); return nullptr; }
  AXUIElementSetMessagingTimeout((AXUIElementRef)win, 0.15);
  return (AXUIElementRef)win;
}

static napi_value focusedWindowFrame(napi_env e, napi_callback_info) {
  @autoreleasepool {
    AXUIElementRef win = copyFrontWindow();
    if (win) {
      CFTypeRef position = nullptr, size = nullptr;
      AXError posError = AXUIElementCopyAttributeValue(win, kAXPositionAttribute, &position);
      AXError sizeError = AXUIElementCopyAttributeValue(win, kAXSizeAttribute, &size);
      CGPoint point = CGPointZero;
      CGSize dimensions = CGSizeZero;
      bool ok = posError == kAXErrorSuccess && sizeError == kAXErrorSuccess && position && size &&
        CFGetTypeID(position) == AXValueGetTypeID() && CFGetTypeID(size) == AXValueGetTypeID() &&
        AXValueGetValue((AXValueRef)position, kAXValueTypeCGPoint, &point) &&
        AXValueGetValue((AXValueRef)size, kAXValueTypeCGSize, &dimensions) &&
        std::isfinite(point.x) && std::isfinite(point.y) &&
        std::isfinite(dimensions.width) && std::isfinite(dimensions.height) && dimensions.width > 0 && dimensions.height > 0;
      if (position) CFRelease(position);
      if (size) CFRelease(size);
      CFRelease(win);
      if (ok) {
        napi_value rect;
        napi_create_object(e, &rect);
        prop(e, rect, "x", point.x);
        prop(e, rect, "y", point.y);
        prop(e, rect, "width", dimensions.width);
        prop(e, rect, "height", dimensions.height);
        return rect;
      }
    }
  }
  napi_value result;
  napi_get_null(e, &result);
  return result;
}

static void onMain(void (^block)(void)) {
  if (NSThread.isMainThread) block();
  else dispatch_sync(dispatch_get_main_queue(), block);
}

static void stopCopyMonitoring() {
  onMain(^{
    if (g_copy_monitor) [NSEvent removeMonitor:g_copy_monitor];
    g_copy_monitor = nil;
    g_last_copy_time = -1;
    if (g_copy_tsfn) napi_release_threadsafe_function(g_copy_tsfn, napi_tsfn_abort);
    g_copy_tsfn = nullptr;
  });
}

static void callCopyJS(napi_env env, napi_value callback, void*, void* data) {
  auto* event = (CopyWatchEvent*)data;
  if (env && callback) {
    napi_value result, doubleCopy, receiver;
    napi_create_object(env, &result);
    napi_get_boolean(env, event->doubleCopy, &doubleCopy);
    napi_set_named_property(env, result, "doubleCopy", doubleCopy);
    prop(env, result, "timestamp", event->timestamp);
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, callback, 1, &result, nullptr);
  }
  delete event;
}

static napi_value startCopyWatch(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  napi_valuetype type;
  if (n != 1 || napi_typeof(e, args[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(e, nullptr, "copy watch callback required");
    return nullptr;
  }
  stopCopyMonitoring();
  napi_value name;
  napi_create_string_utf8(e, "lasso-copy-watch", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                    callCopyJS, &g_copy_tsfn) != napi_ok) {
    napi_throw_error(e, nullptr, "Could not create copy watch callback");
    return nullptr;
  }
  napi_unref_threadsafe_function(e, g_copy_tsfn);
  onMain(^{
    g_copy_monitor = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^(NSEvent* event) {
      if (event.CGEvent && CGEventGetIntegerValueField(event.CGEvent, kCGEventSourceUserData) == kLassoCopyEvent) return;
      NSEventModifierFlags excluded = NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagShift;
      if (event.keyCode != 8 || event.isARepeat || !(event.modifierFlags & NSEventModifierFlagCommand) ||
          (event.modifierFlags & excluded) || !g_copy_tsfn) return;
      double interval = event.timestamp - g_last_copy_time;
      bool doubleCopy = g_last_copy_time >= 0 && interval >= 0 && interval <= 0.450;
      g_last_copy_time = event.timestamp;
      auto* copy = new CopyWatchEvent{doubleCopy, NSDate.date.timeIntervalSince1970 * 1000.0};
      if (napi_call_threadsafe_function(g_copy_tsfn, copy, napi_tsfn_nonblocking) != napi_ok) delete copy;
    }];
  });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value stopCopyWatch(napi_env e, napi_callback_info) {
  stopCopyMonitoring();
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static bool axWindowRect(AXUIElementRef window, NSRect* rect) {
  CFTypeRef position = nullptr, size = nullptr;
  CGPoint point = CGPointZero;
  CGSize dimensions = CGSizeZero;
  bool ok = AXUIElementCopyAttributeValue(window, kAXPositionAttribute, &position) == kAXErrorSuccess &&
    AXUIElementCopyAttributeValue(window, kAXSizeAttribute, &size) == kAXErrorSuccess && position && size &&
    CFGetTypeID(position) == AXValueGetTypeID() && CFGetTypeID(size) == AXValueGetTypeID() &&
    AXValueGetValue((AXValueRef)position, kAXValueTypeCGPoint, &point) &&
    AXValueGetValue((AXValueRef)size, kAXValueTypeCGSize, &dimensions) &&
    std::isfinite(point.x) && std::isfinite(point.y) && std::isfinite(dimensions.width) &&
    std::isfinite(dimensions.height) && dimensions.width > 0 && dimensions.height > 0;
  if (position) CFRelease(position);
  if (size) CFRelease(size);
  if (ok) *rect = NSMakeRect(point.x, point.y, dimensions.width, dimensions.height);
  return ok;
}

static double screenTop() { return primaryScreenTop(); }
static NSRect axRectFromScreenRect(NSRect rect) { return axRectFromCocoaRect(rect); }

static void cancelSnapDwell() {
  if (g_snap_dwell_timer) {
    dispatch_source_cancel(g_snap_dwell_timer);
    g_snap_dwell_timer = nil;
  }
}

static void resetDragSnap() {
  cancelSnapDwell();
  [g_snap_preview orderOut:nil];
  if (g_drag_snap.window) CFRelease(g_drag_snap.window);
  g_drag_snap = DragSnapSession{};
}

static void showSnapPreview(NSRect frame) {
  if (!g_snap_preview) {
    g_snap_preview = [[SnapPreviewOverlay alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
                                                          backing:NSBackingStoreBuffered defer:NO];
    g_snap_preview.releasedWhenClosed = NO;
    g_snap_preview.opaque = NO;
    g_snap_preview.backgroundColor = NSColor.clearColor;
    g_snap_preview.hasShadow = NO;
    g_snap_preview.ignoresMouseEvents = YES;
    g_snap_preview.level = NSScreenSaverWindowLevel;
    g_snap_preview.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
      NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorStationary |
      NSWindowCollectionBehaviorIgnoresCycle;
    g_snap_preview.contentView.wantsLayer = YES;
    CAShapeLayer* shape = [CAShapeLayer layer];
    NSColor* clay = [NSColor colorWithSRGBRed:217.0/255.0 green:119.0/255.0 blue:87.0/255.0 alpha:1];
    shape.strokeColor = [clay colorWithAlphaComponent:0.85].CGColor;
    shape.fillColor = [clay colorWithAlphaComponent:0.14].CGColor;
    shape.lineWidth = 1.5;
    [g_snap_preview.contentView.layer addSublayer:shape];
  }
  [g_snap_preview setFrame:frame display:NO];
  CAShapeLayer* shape = (CAShapeLayer*)g_snap_preview.contentView.layer.sublayers.firstObject;
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  shape.frame = NSMakeRect(0, 0, frame.size.width, frame.size.height);
  CGPathRef path = CGPathCreateWithRoundedRect(CGRectInset(shape.bounds, 1, 1), 10, 10, nullptr);
  shape.path = path;
  [CATransaction commit];
  CGPathRelease(path);
  [g_snap_preview orderFrontRegardless];
}

static bool snapTargetAtPoint(NSPoint point, NSRect* target, bool* needsDwell, int* zoneId) {
  for (NSScreen* screen in NSScreen.screens) {
    NSRect frame = screen.frame;
    if (point.x < NSMinX(frame) || point.x > NSMaxX(frame) ||
        point.y < NSMinY(frame) || point.y > NSMaxY(frame)) continue;
    NSRect visible = screen.visibleFrame;
    const double gap = 8.0;
    double halfW = std::round((visible.size.width - gap * 3.0) * 0.5);
    double halfH = std::round((visible.size.height - gap * 3.0) * 0.5);
    double fullW = visible.size.width - gap * 2.0;
    double fullH = visible.size.height - gap * 2.0;

    bool inLeftCornerX = point.x <= NSMinX(visible) + 48.0;
    bool inRightCornerX = point.x >= NSMaxX(visible) - 48.0;
    bool inTopCornerY = point.y >= NSMaxY(visible) - 44.0;
    bool inBottomCornerY = point.y <= NSMinY(visible) + 44.0;

    bool nearLeft = point.x <= NSMinX(visible) + 30.0;
    bool nearRight = point.x >= NSMaxX(visible) - 30.0;
    bool nearTop = point.y >= NSMaxY(visible) - 28.0;
    bool nearBottom = point.y <= NSMinY(visible) + 32.0;

    if ((inLeftCornerX || inRightCornerX) && (inTopCornerY || inBottomCornerY)) {
      *needsDwell = false;
      *zoneId = (inRightCornerX ? 2 : 1) + (inTopCornerY ? 0 : 2);
      *target = NSMakeRect(
        visible.origin.x + (inRightCornerX ? gap * 2.0 + halfW : gap),
        visible.origin.y + (inTopCornerY ? gap * 2.0 + halfH : gap),
        halfW,
        halfH
      );
      return true;
    }
    if (nearLeft || nearRight) {
      *needsDwell = false;
      *zoneId = nearRight ? 6 : 5;
      *target = NSMakeRect(
        visible.origin.x + (nearRight ? gap * 2.0 + halfW : gap),
        visible.origin.y + gap,
        halfW,
        fullH
      );
      return true;
    }
    if (nearTop) {
      double rx = (point.x - NSMinX(visible)) / std::max(1.0, (double)visible.size.width);
      if (rx >= 0.32 && rx <= 0.68) {
        *needsDwell = true;
        *zoneId = 10;
        *target = NSMakeRect(visible.origin.x + gap, visible.origin.y + gap, fullW, fullH);
        return true;
      }
      return false;
    }
    if (nearBottom) {
      *needsDwell = true;
      double rx = std::clamp((point.x - NSMinX(visible)) / std::max(1.0, (double)visible.size.width), 0.0, 1.0);
      double thirdW = std::round((visible.size.width - gap * 4.0) / 3.0);
      double twoThirdW = thirdW * 2.0 + gap;
      if (rx < 0.28) {
        *zoneId = 20;
        *target = NSMakeRect(visible.origin.x + gap, visible.origin.y + gap, thirdW, fullH);
      } else if (rx < 0.39) {
        *zoneId = 21;
        *target = NSMakeRect(visible.origin.x + gap, visible.origin.y + gap, twoThirdW, fullH);
      } else if (rx <= 0.61) {
        *zoneId = 22;
        *target = NSMakeRect(visible.origin.x + gap * 2.0 + thirdW, visible.origin.y + gap, thirdW, fullH);
      } else if (rx <= 0.72) {
        *zoneId = 23;
        *target = NSMakeRect(NSMaxX(visible) - gap - twoThirdW, visible.origin.y + gap, twoThirdW, fullH);
      } else {
        *zoneId = 24;
        *target = NSMakeRect(NSMaxX(visible) - gap - thirdW, visible.origin.y + gap, thirdW, fullH);
      }
      return true;
    }
    return false;
  }
  return false;
}

static void recordSnappedWindow(AXUIElementRef win, NSRect original, NSRect target) {
  NSRect actual = target;
  axWindowRect(win, &actual);
  auto origin = std::find_if(g_snapped_origins.begin(), g_snapped_origins.end(),
    [win](const SnappedOrigin& item) { return CFEqual(item.window, win); });
  if (origin != g_snapped_origins.end()) {
    origin->original = original;
    origin->snapped = actual;
  } else {
    g_snapped_origins.push_back({(AXUIElementRef)CFRetain(win), original, actual});
  }
}

static void bindDragSnapWindow(NSPoint point) {
  AXUIElementRef window = copyFrontWindow();
  NSRect rect;
  if (!window) return;
  AXUIElementSetMessagingTimeout(window, 0.12);
  if (!axWindowRect(window, &rect)) { CFRelease(window); return; }
  g_drag_snap.window = window;
  g_drag_snap.initial = g_drag_snap.original = rect;
  g_drag_snap.down = point;
  g_drag_snap.grabRatioX = std::clamp((point.x - rect.origin.x) / rect.size.width, 0.0, 1.0);
  g_drag_snap.grabOffsetY = std::clamp(screenTop() - point.y - rect.origin.y, 0.0, rect.size.height);
  for (auto it = g_snapped_origins.begin(); it != g_snapped_origins.end(); ++it) {
    if (!CFEqual(it->window, window)) continue;
    if (std::abs(rect.size.width - it->snapped.size.width) <= 16 &&
        std::abs(rect.size.height - it->snapped.size.height) <= 16) {
      g_drag_snap.original = it->original;
      g_drag_snap.canRestore = true;
    } else {
      CFRelease(it->window);
      g_snapped_origins.erase(it);
    }
    break;
  }
}

static void handleDragSnap(NSEvent* event) {
  NSPoint point = NSEvent.mouseLocation;
  if (event.type == NSEventTypeLeftMouseDown) {
    resetDragSnap();
    bindDragSnapWindow(point);
    return;
  }
  if (!g_drag_snap.window && event.type == NSEventTypeLeftMouseDragged) {
    bindDragSnapWindow(point);
  }
  if (!g_drag_snap.window) return;
  if (event.type == NSEventTypeLeftMouseUp) {
    [g_snap_preview orderOut:nil];
    if (g_drag_snap.active && g_drag_snap.hasTarget) {
      AXUIElementRef win = (AXUIElementRef)CFRetain(g_drag_snap.window);
      NSRect original = g_drag_snap.original;
      NSRect target = axRectFromScreenRect(g_drag_snap.target);
      if (setAxWindowRect(win, target.origin.x, target.origin.y, target.size.width, target.size.height)) {
        recordSnappedWindow(win, original, target);
      }
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 35 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (setAxWindowRect(win, target.origin.x, target.origin.y, target.size.width, target.size.height)) {
          recordSnappedWindow(win, original, target);
        }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 65 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
          setAxWindowRect(win, target.origin.x, target.origin.y, target.size.width, target.size.height);
          recordSnappedWindow(win, original, target);
          CFRelease(win);
        });
      });
    }
    resetDragSnap();
    return;
  }
  NSRect current;
  if (!axWindowRect(g_drag_snap.window, &current)) { resetDragSnap(); return; }
  if (std::abs(current.size.width - g_drag_snap.initial.size.width) > 12 ||
      std::abs(current.size.height - g_drag_snap.initial.size.height) > 12) {
    for (auto it = g_snapped_origins.begin(); it != g_snapped_origins.end(); ++it) {
      if (!CFEqual(it->window, g_drag_snap.window)) continue;
      CFRelease(it->window);
      g_snapped_origins.erase(it);
      break;
    }
    resetDragSnap();
    return;
  }
  if (!g_drag_snap.active) {
    if (std::hypot(current.origin.x - g_drag_snap.initial.origin.x, current.origin.y - g_drag_snap.initial.origin.y) < 0.5) return;
    g_drag_snap.active = true;
  }
  if (g_drag_snap.canRestore && std::hypot(point.x - g_drag_snap.down.x, point.y - g_drag_snap.down.y) > 18) {
    NSRect original = g_drag_snap.original;
    double x = point.x - original.size.width * g_drag_snap.grabRatioX;
    double y = screenTop() - point.y - std::min(g_drag_snap.grabOffsetY, original.size.height);
    if (setAxWindowRect(g_drag_snap.window, x, y, original.size.width, original.size.height)) {
      for (auto it = g_snapped_origins.begin(); it != g_snapped_origins.end(); ++it) {
        if (!CFEqual(it->window, g_drag_snap.window)) continue;
        CFRelease(it->window);
        g_snapped_origins.erase(it);
        break;
      }
      g_drag_snap.canRestore = false;
    }
  }
  NSRect candidate = NSZeroRect;
  bool needsDwell = false;
  int zoneId = 0;
  if (!snapTargetAtPoint(point, &candidate, &needsDwell, &zoneId)) {
    cancelSnapDwell();
    g_drag_snap.dwellZone = 0;
    g_drag_snap.dwellArmed = false;
    g_drag_snap.hasTarget = false;
    [g_snap_preview orderOut:nil];
    return;
  }
  if (!needsDwell) {
    cancelSnapDwell();
    g_drag_snap.dwellZone = zoneId;
    g_drag_snap.dwellArmed = true;
    g_drag_snap.target = candidate;
    g_drag_snap.hasTarget = true;
    showSnapPreview(g_drag_snap.target);
    return;
  }
  g_drag_snap.pendingTarget = candidate;
  if (g_drag_snap.dwellZone == zoneId) {
    if (g_drag_snap.dwellArmed) {
      g_drag_snap.target = candidate;
      g_drag_snap.hasTarget = true;
      showSnapPreview(g_drag_snap.target);
    }
    return;
  }
  cancelSnapDwell();
  g_drag_snap.dwellZone = zoneId;
  g_drag_snap.dwellArmed = false;
  g_drag_snap.hasTarget = false;
  [g_snap_preview orderOut:nil];
  int expectedZone = zoneId;
  int dwellMs = std::clamp(g_snap_dwell_ms, 80, 1200);
  g_snap_dwell_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_timer(g_snap_dwell_timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)dwellMs * NSEC_PER_MSEC), DISPATCH_TIME_FOREVER, 0);
  dispatch_source_set_event_handler(g_snap_dwell_timer, ^{
    cancelSnapDwell();
    if (!g_drag_snap.window || !g_drag_snap.active || g_drag_snap.dwellZone != expectedZone) return;
    g_drag_snap.dwellArmed = true;
    g_drag_snap.target = g_drag_snap.pendingTarget;
    g_drag_snap.hasTarget = true;
    showSnapPreview(g_drag_snap.target);
  });
  dispatch_resume(g_snap_dwell_timer);
}

static void stopDragSnapMonitoring() {
  onMain(^{
    if (g_drag_snap_monitor) [NSEvent removeMonitor:g_drag_snap_monitor];
    g_drag_snap_monitor = nil;
    resetDragSnap();
    [g_snap_preview close];
    g_snap_preview = nil;
    for (const auto& origin : g_snapped_origins) CFRelease(origin.window);
    g_snapped_origins.clear();
  });
}

static napi_value setWindowDragSnapEnabled(napi_env e, napi_callback_info info) {
  size_t n = 2;
  napi_value args[2];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  bool enabled = false;
  if (n < 1 || napi_get_value_bool(e, args[0], &enabled) != napi_ok) {
    napi_throw_type_error(e, nullptr, "drag snap enabled boolean required");
    return nullptr;
  }
  if (n >= 2) {
    int32_t dwellMs = 250;
    if (napi_get_value_int32(e, args[1], &dwellMs) == napi_ok) {
      g_snap_dwell_ms = std::clamp((int)dwellMs, 80, 1200);
    }
  }
  if (!enabled) stopDragSnapMonitoring();
  else onMain(^{
    if (g_drag_snap_monitor) return;
    g_drag_snap_monitor = [NSEvent addGlobalMonitorForEventsMatchingMask:
      NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp
      handler:^(NSEvent* event) { handleDragSnap(event); }];
  });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static void cancelFinderHold() {
  if (g_finder_timer) {
    dispatch_source_cancel(g_finder_timer);
    g_finder_timer = nil;
  }
}

static void stopFinderMonitoring() {
  onMain(^{
    cancelFinderHold();
    if (g_finder_monitor) {
      [NSEvent removeMonitor:g_finder_monitor];
      g_finder_monitor = nil;
    }
    if (g_finder_tsfn) {
      napi_release_threadsafe_function(g_finder_tsfn, napi_tsfn_abort);
      g_finder_tsfn = nullptr;
    }
  });
}

static bool finderIsFrontmost() {
  return [NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier isEqualToString:@"com.apple.finder"];
}

static void callFinderJS(napi_env env, napi_value callback, void*, void* data) {
  auto* point = (FinderTrigger*)data;
  if (env && callback) {
    napi_value result, trigger, receiver;
    napi_create_object(env, &result);
    prop(env, result, "x", point->x);
    prop(env, result, "y", point->y);
    napi_create_string_utf8(env, point->rightHold ? "right-hold" : "middle", NAPI_AUTO_LENGTH, &trigger);
    napi_set_named_property(env, result, "trigger", trigger);
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, callback, 1, &result, nullptr);
  }
  delete point;
}

static void emitFinderTrigger(NSPoint point, bool rightHold) {
  NSScreen* primary = NSScreen.screens.firstObject;
  if (!g_finder_tsfn || !primary) return;
  auto* event = new FinderTrigger{point.x, NSMaxY(primary.frame) - point.y, rightHold};
  if (napi_call_threadsafe_function(g_finder_tsfn, event, napi_tsfn_nonblocking) != napi_ok) delete event;
}

static napi_value startFinderTrigger(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  napi_valuetype type;
  if (n != 1 || napi_typeof(e, args[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(e, nullptr, "Finder trigger callback required");
    return nullptr;
  }
  stopFinderMonitoring();
  napi_value name;
  napi_create_string_utf8(e, "lasso-finder-trigger", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                    callFinderJS, &g_finder_tsfn) != napi_ok) {
    napi_throw_error(e, nullptr, "Could not create Finder trigger callback");
    return nullptr;
  }
  napi_unref_threadsafe_function(e, g_finder_tsfn);
  onMain(^{
    NSEventMask mask = NSEventMaskOtherMouseDown | NSEventMaskRightMouseDown | NSEventMaskRightMouseUp |
                       NSEventMaskRightMouseDragged | NSEventMaskLeftMouseDown;
    g_finder_monitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask handler:^(NSEvent* event) {
      if (event.type == NSEventTypeRightMouseUp || event.type == NSEventTypeLeftMouseDown) {
        cancelFinderHold();
        return;
      }
      if (!finderIsFrontmost()) { cancelFinderHold(); return; }
      NSPoint point = NSEvent.mouseLocation;
      if (event.type == NSEventTypeOtherMouseDown && event.buttonNumber == 2) {
        cancelFinderHold();
        if (g_finder_middle_enabled) emitFinderTrigger(point, false);
      } else if (event.type == NSEventTypeRightMouseDragged) {
        if (std::hypot(point.x - g_finder_down.x, point.y - g_finder_down.y) > 6.0) cancelFinderHold();
      } else if (event.type == NSEventTypeRightMouseDown) {
        cancelFinderHold();
        if (!g_finder_right_hold_enabled) return;
        g_finder_down = point;
        g_finder_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        dispatch_source_set_timer(g_finder_timer, dispatch_time(DISPATCH_TIME_NOW, 250 * NSEC_PER_MSEC), DISPATCH_TIME_FOREVER, 0);
        dispatch_source_set_event_handler(g_finder_timer, ^{
          cancelFinderHold();
          if (!finderIsFrontmost()) return;
          CGEventRef down = CGEventCreateKeyboardEvent(nullptr, kVK_Escape, true);
          CGEventRef up = CGEventCreateKeyboardEvent(nullptr, kVK_Escape, false);
          if (down) { CGEventPost(kCGHIDEventTap, down); CFRelease(down); }
          if (up) { CGEventPost(kCGHIDEventTap, up); CFRelease(up); }
          emitFinderTrigger(g_finder_down, true);
        });
        dispatch_resume(g_finder_timer);
      }
    }];
  });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value stopFinderTrigger(napi_env e, napi_callback_info) {
  stopFinderMonitoring();
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value setFinderTriggerOptions(napi_env e, napi_callback_info info) {
  size_t n = 2;
  napi_value args[2];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  if (n >= 1) napi_get_value_bool(e, args[0], &g_finder_middle_enabled);
  if (n >= 2) napi_get_value_bool(e, args[1], &g_finder_right_hold_enabled);
  if (!g_finder_right_hold_enabled) onMain(^{ cancelFinderHold(); });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value snapWindow(napi_env e, napi_callback_info info) {
  size_t n = 4;
  napi_value args[4];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  bool ok = false;
  if (n >= 4 && AXIsProcessTrusted()) {
    double x = 0, y = 0, w = 800, h = 600;
    napi_get_value_double(e, args[0], &x);
    napi_get_value_double(e, args[1], &y);
    napi_get_value_double(e, args[2], &w);
    napi_get_value_double(e, args[3], &h);
    @autoreleasepool {
      AXUIElementRef win = copyFrontWindow();
      if (win) {
        ok = setAxWindowRect(win, x, y, w, h);
        CFRelease(win);
      }
    }
  }
  napi_value res;
  napi_get_boolean(e, ok, &res);
  return res;
}

static napi_value tileTwoWindows(napi_env e, napi_callback_info info) {
  size_t n = 8;
  napi_value args[8];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  int moved = 0;
  if (n >= 8 && AXIsProcessTrusted()) {
    double coords[8] = {0};
    for (int i = 0; i < 8; i++) napi_get_value_double(e, args[i], &coords[i]);
    @autoreleasepool {
      CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
      if (list) {
        pid_t selfPid = getpid();
        std::vector<pid_t> seenPids;
        for (NSDictionary* w in (__bridge NSArray*)list) {
          if ([w[(id)kCGWindowLayer] intValue] != 0) continue;
          pid_t pid = [w[(id)kCGWindowOwnerPID] intValue];
          if (pid <= 0 || pid == selfPid) continue;
          if (std::find(seenPids.begin(), seenPids.end(), pid) != seenPids.end()) continue;
          AXUIElementRef appRef = AXUIElementCreateApplication(pid);
          CFTypeRef winRef = nullptr;
          if (AXUIElementCopyAttributeValue(appRef, kAXFocusedWindowAttribute, &winRef) == kAXErrorSuccess && winRef) {
            int base = moved * 4;
            if (setAxWindowRect((AXUIElementRef)winRef, coords[base], coords[base + 1], coords[base + 2], coords[base + 3])) {
              seenPids.push_back(pid);
              moved++;
            }
            CFRelease(winRef);
          }
          CFRelease(appRef);
          if (moved >= 2) break;
        }
        CFRelease(list);
      }
    }
  }
  napi_value res;
  napi_create_int32(e, moved, &res);
  return res;
}

static napi_value frontmostApp(napi_env e, napi_callback_info) {
  napi_value obj;
  napi_create_object(e, &obj);
  @autoreleasepool {
    NSRunningApplication* app = [[NSWorkspace sharedWorkspace] frontmostApplication];
    NSString* bundleId = app.bundleIdentifier ?: @"";
    NSString* name = app.localizedName ?: @"";
    napi_value bVal, nVal, pVal;
    napi_create_string_utf8(e, bundleId.UTF8String, NAPI_AUTO_LENGTH, &bVal);
    napi_create_string_utf8(e, name.UTF8String, NAPI_AUTO_LENGTH, &nVal);
    napi_create_int32(e, app ? app.processIdentifier : 0, &pVal);
    napi_set_named_property(e, obj, "bundleId", bVal);
    napi_set_named_property(e, obj, "name", nVal);
    napi_set_named_property(e, obj, "pid", pVal);
  }
  return obj;
}

static pid_t g_cached_front_pid = 0;
static double g_cached_menu_time = 0.0;
static NSRect g_cached_menu_frame = {};
static double g_cached_left_menu_right = 320.0;

enum class BlockerMode {
  None,
  NeedsCalib,
  Calibrating,
  Sentinel,
  Active
};

static NSStatusItem* g_island_blocker_item = nil;
static NSString* g_blocker_current_key = nil;
static id g_blocker_move_obs = nil;
static id g_blocker_resize_obs = nil;
static id g_blocker_screen_obs = nil;
static id g_blocker_wake_obs = nil;
static id g_blocker_screens_wake_obs = nil;
static id g_blocker_space_obs = nil;
static id g_blocker_app_act_obs = nil;
static id g_blocker_app_term_obs = nil;
static id g_blocker_screen_params_obs = nil;
static id g_blocker_unlock_obs = nil;
static napi_threadsafe_function g_island_anchor_tsfn = nullptr;
static BlockerMode g_blocker_mode = BlockerMode::None;
static struct {
  bool onSecondary;
  double length;
  double restoringUntil;
} g_blocker_suspension = {};
static bool g_blocker_wanted = false;
static NSRect g_blocker_screen_frame = {};
static double g_blocker_capsule_w = 188.0;
static double g_blocker_left_menu_right = 320.0;
static double g_last_good_pref_pos = 0.0;
static double g_last_good_screen_w = 0.0;
static double g_blocker_slot_anchor_x = 0.0;
static double g_blocker_settled_anchor_x = 0.0;
static bool g_has_blocker_slot_anchor = false;
static double g_blocker_last_calib_time = 0.0;
static int g_blocker_fail_retries = 0;
static bool g_blocker_pending_reset = false;
static bool g_blocker_pending_bypass = false;
static int g_blocker_seq = 0;
static int g_blocker_calib_gen = 0;
static int g_blocker_verify_gen = 0;
static int g_island_screen_params_gen = 0;

static void startBlockerCalibration(double screenOriginX, double screenTopY, double screenWidth,
                                    double screenCenterX, double capsuleW, double leftMenuRightX);
static void scheduleBlockerVerifyOrRecalibOnMain(int delayMs, bool resetRetries, bool bypassCooldown = false);

static double measureLeftMenuRightX(NSRect frame, double screenWidth) {
  double now = CFAbsoluteTimeGetCurrent();
  double leftMenuRightX = frame.origin.x + std::min(310.0, screenWidth * 0.22);
  if (!AXIsProcessTrusted()) return leftMenuRightX;
  NSRunningApplication* front = [[NSWorkspace sharedWorkspace] frontmostApplication];
  pid_t frontPid = front ? front.processIdentifier : 0;
  if (frontPid > 0 && frontPid == g_cached_front_pid && NSEqualRects(frame, g_cached_menu_frame) &&
      (now - g_cached_menu_time) < 2.5) {
    return g_cached_left_menu_right;
  }
  if (frontPid > 0) {
    AXUIElementRef appRef = AXUIElementCreateApplication(frontPid);
    AXUIElementSetMessagingTimeout(appRef, 0.04f);
    CFTypeRef menuBarRef = nullptr;
    if (AXUIElementCopyAttributeValue(appRef, kAXMenuBarAttribute, &menuBarRef) == kAXErrorSuccess && menuBarRef) {
      CFTypeRef childrenRef = nullptr;
      if (AXUIElementCopyAttributeValue((AXUIElementRef)menuBarRef, kAXChildrenAttribute, &childrenRef) == kAXErrorSuccess && childrenRef) {
        double maxRight = 0.0;
        for (id child in (__bridge NSArray*)childrenRef) {
          AXUIElementRef item = (__bridge AXUIElementRef)child;
          CFTypeRef posRef = nullptr, sizeRef = nullptr;
          CGPoint p = CGPointZero;
          CGSize s = CGSizeZero;
          if (AXUIElementCopyAttributeValue(item, kAXPositionAttribute, &posRef) == kAXErrorSuccess && posRef) {
            AXValueGetValue((AXValueRef)posRef, kAXValueTypeCGPoint, &p);
            CFRelease(posRef);
          }
          if (AXUIElementCopyAttributeValue(item, kAXSizeAttribute, &sizeRef) == kAXErrorSuccess && sizeRef) {
            AXValueGetValue((AXValueRef)sizeRef, kAXValueTypeCGSize, &s);
            CFRelease(sizeRef);
          }
          if (p.x >= frame.origin.x && p.x < frame.origin.x + screenWidth * 0.65 && s.width > 4.0) {
            maxRight = std::max(maxRight, (double)(p.x + s.width));
          }
        }
        if (maxRight > frame.origin.x + 40.0) leftMenuRightX = maxRight;
        CFRelease(childrenRef);
      }
      CFRelease(menuBarRef);
    }
    CFRelease(appRef);
    g_cached_front_pid = frontPid;
    g_cached_menu_time = now;
    g_cached_menu_frame = frame;
    g_cached_left_menu_right = leftMenuRightX;
  }
  return leftMenuRightX;
}

static void callIslandAnchorJS(napi_env env, napi_value cb, void*, void*) {
  if (env && cb) {
    napi_value recv;
    napi_get_undefined(env, &recv);
    napi_call_function(env, recv, cb, 0, nullptr, nullptr);
  }
}

static void notifyIslandAnchorChanged() {
  if (g_island_anchor_tsfn) {
    napi_call_threadsafe_function(g_island_anchor_tsfn, nullptr, napi_tsfn_nonblocking);
  }
}

static bool isScreenLockedOrOffConsole() {
  CFDictionaryRef dict = CGSessionCopyCurrentDictionary();
  if (!dict) return false;
  bool locked = false;
  const void* onConsole = CFDictionaryGetValue(dict, kCGSessionOnConsoleKey);
  if (onConsole && CFGetTypeID(onConsole) == CFBooleanGetTypeID() && !CFBooleanGetValue((CFBooleanRef)onConsole)) {
    locked = true;
  }
  const void* screenLocked = CFDictionaryGetValue(dict, CFSTR("CGSSessionScreenIsLocked"));
  if (screenLocked && CFGetTypeID(screenLocked) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)screenLocked)) {
    locked = true;
  }
  CFRelease(dict);
  return locked;
}

static void detachBlockerWindowObservers() {
  NSNotificationCenter* nc = [NSNotificationCenter defaultCenter];
  if (g_blocker_move_obs) {
    [nc removeObserver:g_blocker_move_obs];
    g_blocker_move_obs = nil;
  }
  if (g_blocker_resize_obs) {
    [nc removeObserver:g_blocker_resize_obs];
    g_blocker_resize_obs = nil;
  }
  if (g_blocker_screen_obs) {
    [nc removeObserver:g_blocker_screen_obs];
    g_blocker_screen_obs = nil;
  }
}

static void detachBlockerEnvObserversOnMain() {
  NSNotificationCenter* wsCenter = [NSWorkspace sharedWorkspace].notificationCenter;
  if (g_blocker_wake_obs) {
    [wsCenter removeObserver:g_blocker_wake_obs];
    g_blocker_wake_obs = nil;
  }
  if (g_blocker_screens_wake_obs) {
    [wsCenter removeObserver:g_blocker_screens_wake_obs];
    g_blocker_screens_wake_obs = nil;
  }
  if (g_blocker_space_obs) {
    [wsCenter removeObserver:g_blocker_space_obs];
    g_blocker_space_obs = nil;
  }
  if (g_blocker_app_act_obs) {
    [wsCenter removeObserver:g_blocker_app_act_obs];
    g_blocker_app_act_obs = nil;
  }
  if (g_blocker_app_term_obs) {
    [wsCenter removeObserver:g_blocker_app_term_obs];
    g_blocker_app_term_obs = nil;
  }
  if (g_blocker_screen_params_obs) {
    g_island_screen_params_gen++;
    [[NSNotificationCenter defaultCenter] removeObserver:g_blocker_screen_params_obs];
    g_blocker_screen_params_obs = nil;
  }
  if (g_blocker_unlock_obs) {
    [[NSDistributedNotificationCenter defaultCenter] removeObserver:g_blocker_unlock_obs];
    g_blocker_unlock_obs = nil;
  }
}

static void ensureBlockerEnvObserversOnMain() {
  if (g_blocker_wake_obs) return;
  NSNotificationCenter* wsCenter = [NSWorkspace sharedWorkspace].notificationCenter;
  g_blocker_wake_obs = [wsCenter addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    scheduleBlockerVerifyOrRecalibOnMain(1000, true);
  }];
  g_blocker_screens_wake_obs = [wsCenter addObserverForName:NSWorkspaceScreensDidWakeNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    scheduleBlockerVerifyOrRecalibOnMain(800, true);
  }];
  g_blocker_space_obs = [wsCenter addObserverForName:NSWorkspaceActiveSpaceDidChangeNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    if (g_blocker_mode == BlockerMode::NeedsCalib || g_blocker_mode == BlockerMode::Active || g_blocker_mode == BlockerMode::Sentinel) {
      scheduleBlockerVerifyOrRecalibOnMain(500, false);
    }
  }];
  g_blocker_app_act_obs = [wsCenter addObserverForName:NSWorkspaceDidActivateApplicationNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    // Only retry on app activation when we haven't established a slot/sentinel yet (e.g. startup on a secondary display).
    if (g_blocker_mode == BlockerMode::NeedsCalib) {
      scheduleBlockerVerifyOrRecalibOnMain(400, false);
    }
  }];
  g_blocker_app_term_obs = [wsCenter addObserverForName:NSWorkspaceDidTerminateApplicationNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    if (g_blocker_mode == BlockerMode::Active) {
      scheduleBlockerVerifyOrRecalibOnMain(800, false);
    }
  }];
  g_blocker_screen_params_obs = [[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidChangeScreenParametersNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    g_cached_front_pid = 0;
    if (g_blocker_wanted) scheduleBlockerVerifyOrRecalibOnMain(450, true);
    // A physical notch has no blocker. Re-read NSScreen after it settles even in that case.
    int gen = ++g_island_screen_params_gen;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 450 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
      if (gen != g_island_screen_params_gen) return;
      g_cached_front_pid = 0;
      notifyIslandAnchorChanged();
    });
  }];
  g_blocker_unlock_obs = [[NSDistributedNotificationCenter defaultCenter] addObserverForName:@"com.apple.screenIsUnlocked" object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    scheduleBlockerVerifyOrRecalibOnMain(800, true);
  }];
}

static void hideBlockerWindow() {
  NSWindow* win = g_island_blocker_item.button.window;
  if (win && !win.ignoresMouseEvents) win.ignoresMouseEvents = YES;
  if (win && win.alphaValue != 0.0) win.alphaValue = 0.0;
}

static void clearBlockerDefaults() {
  NSUserDefaults* defs = [NSUserDefaults standardUserDefaults];
  NSDictionary<NSString*, id>* dict = [defs dictionaryRepresentation];
  for (NSString* key in [dict allKeys]) {
    if ([key hasPrefix:@"NSStatusItem Preferred Position LassoNotch"]) {
      [defs removeObjectForKey:key];
    }
  }
  g_blocker_current_key = nil;
}

static void removeBlockerItemOnMain() {
  detachBlockerWindowObservers();
  if (g_island_blocker_item) {
    [[NSStatusBar systemStatusBar] removeStatusItem:g_island_blocker_item];
    g_island_blocker_item = nil;
  }
  if (g_blocker_current_key) {
    [[NSUserDefaults standardUserDefaults] removeObjectForKey:g_blocker_current_key];
    g_blocker_current_key = nil;
  }
}

static void resetBlockerSlotOnMain() {
  g_blocker_calib_gen++;
  g_blocker_verify_gen++;
  g_blocker_wanted = false;
  g_blocker_mode = BlockerMode::None;
  g_blocker_suspension = {};
  g_blocker_fail_retries = 0;
  g_blocker_pending_reset = false;
  g_blocker_pending_bypass = false;
  g_has_blocker_slot_anchor = false;
  g_blocker_screen_frame = NSZeroRect;
  removeBlockerItemOnMain();
  clearBlockerDefaults();
}

static void stopIslandBlocker() {
  onMain(^{
    detachBlockerEnvObserversOnMain();
    resetBlockerSlotOnMain();
    if (g_island_anchor_tsfn) {
      napi_release_threadsafe_function(g_island_anchor_tsfn, napi_tsfn_abort);
      g_island_anchor_tsfn = nullptr;
    }
  });
}

static void createBlockerItemAtPos(double prefPos, double width) {
  removeBlockerItemOnMain();
  NSString* autosave = [NSString stringWithFormat:@"LassoNotchSlot_%d", ++g_blocker_seq];
  NSString* prefKey = [NSString stringWithFormat:@"NSStatusItem Preferred Position %@", autosave];
  g_blocker_current_key = prefKey;
  [[NSUserDefaults standardUserDefaults] setDouble:prefPos forKey:prefKey];
  g_island_blocker_item = [[NSStatusBar systemStatusBar] statusItemWithLength:width];
  g_island_blocker_item.autosaveName = autosave;
  NSStatusBarButton* btn = g_island_blocker_item.button;
  btn.title = @"";
  btn.image = nil;
  btn.enabled = NO;
  btn.appearsDisabled = NO;
  btn.target = nil;
  btn.action = nil;
  btn.hidden = YES;
  if ([btn.cell isKindOfClass:[NSButtonCell class]]) {
    ((NSButtonCell*)btn.cell).highlightsBy = NSNoCellMask;
  }
  hideBlockerWindow();
}

static bool validBlockerWindowFrame(double screenOriginX, double screenTopY, double screenWidth, NSRect* outRect) {
  if (!g_island_blocker_item || !g_island_blocker_item.button || !g_island_blocker_item.button.window) return false;
  NSRect bf = g_island_blocker_item.button.window.frame;
  if (bf.size.height <= 0.0 ||
      bf.origin.y < screenTopY - 45.0 ||
      bf.origin.y > screenTopY + 4.0 ||
      bf.origin.x <= screenOriginX + 120.0 ||
      NSMaxX(bf) > screenOriginX + screenWidth + 4.0) {
    return false;
  }
  if (outRect) *outRect = bf;
  return true;
}

static bool isBlockerOnDifferentScreen(NSRect primaryFrame) {
  NSWindow* win = g_island_blocker_item.button.window;
  if (!win || !win.screen) return false;
  return !NSEqualRects(win.screen.frame, primaryFrame);
}

// The same status item follows menu bar focus. Keep its observers and calibrated position
// while releasing the slot on secondary screens. Setting length can synchronously notify us.
static bool handleActiveBlockerScreenChange(NSRect targetFrame, double capsuleW) {
  if (isBlockerOnDifferentScreen(targetFrame)) {
    if (!g_blocker_suspension.onSecondary) {
      double length = g_island_blocker_item.length;
      g_blocker_suspension.length = length >= 8.0 ? length : std::max(8.0, capsuleW - 16.0);
      g_blocker_suspension.onSecondary = true;
      g_island_blocker_item.length = 0.001;
      hideBlockerWindow();
    }
    return true;
  }
  if (!g_blocker_suspension.onSecondary) return false;
  if (g_island_blocker_item.button.window.screen) {
    g_blocker_suspension.onSecondary = false;
    g_blocker_suspension.restoringUntil = CFAbsoluteTimeGetCurrent() + 0.6;
    g_blocker_fail_retries = 0;
    g_island_blocker_item.length = g_blocker_suspension.length;
    hideBlockerWindow();
    scheduleBlockerVerifyOrRecalibOnMain(300, false, true);
  } else if (g_blocker_fail_retries < 3) {
    g_blocker_fail_retries++;
    scheduleBlockerVerifyOrRecalibOnMain(500, false, true);
  }
  return true;
}

static void pollBlockerFrame(int gen, double screenOriginX, double screenTopY, double screenWidth,
                             double expectedWidth, double maxExpectedRight, int attempt, void (^done)(NSRect bf, bool valid)) {
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 45 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (gen != g_blocker_calib_gen) return;
    hideBlockerWindow();
    NSRect bf = NSZeroRect;
    bool ok = validBlockerWindowFrame(screenOriginX, screenTopY, screenWidth, &bf);
    if (ok && expectedWidth > 0.0 && std::abs(bf.size.width - expectedWidth) > 6.0) {
      ok = false;
    }
    if (ok && maxExpectedRight > 0.0 && NSMaxX(bf) > maxExpectedRight) {
      ok = false;
    }
    if (ok) {
      done(bf, true);
    } else if (attempt < 9) {
      pollBlockerFrame(gen, screenOriginX, screenTopY, screenWidth, expectedWidth, maxExpectedRight, attempt + 1, done);
    } else {
      bool fallbackOk = validBlockerWindowFrame(screenOriginX, screenTopY, screenWidth, &bf);
      done(fallbackOk ? bf : NSZeroRect, fallbackOk);
    }
  });
}

static void attachBlockerWindowObservers(int gen, double screenOriginX, double screenTopY,
                                         double screenWidth, double capsuleW, double capsuleRight) {
  detachBlockerWindowObservers();
  if (!g_island_blocker_item || !g_island_blocker_item.button || !g_island_blocker_item.button.window) return;
  NSWindow* win = g_island_blocker_item.button.window;
  NSRect targetFrame = g_blocker_screen_frame;
  auto onWindowGeometry = ^(NSNotification*) {
    if (gen != g_blocker_calib_gen) return;
    hideBlockerWindow();
    NSRect bf = NSZeroRect;
    bool valid = validBlockerWindowFrame(screenOriginX, screenTopY, screenWidth, &bf);

    if (g_blocker_mode == BlockerMode::NeedsCalib) {
      // Deferred on a secondary display via a 0.001pt invisible sentinel; once focus returns to primary
      // (even within the same application), macOS moves NSStatusBarWindow here and fires this observer.
      if (valid || (win.screen && !isBlockerOnDifferentScreen(targetFrame))) {
        scheduleBlockerVerifyOrRecalibOnMain(300, false, true);
      }
      return;
    }

    if (g_blocker_mode == BlockerMode::Sentinel) {
      double elapsed = CFAbsoluteTimeGetCurrent() - g_blocker_last_calib_time;
      if (!valid) {
        if (!isBlockerOnDifferentScreen(targetFrame)) {
          int delayMs = std::max(600, (int)std::ceil((4.1 - elapsed) * 1000.0));
          scheduleBlockerVerifyOrRecalibOnMain(delayMs, false);
        }
        return;
      }
      // Leftmost status bar icons crossed into the capsule zone — carve out a 188pt slot.
      // Never drop movements during cooldown: schedule for the cooldown deadline instead.
      if (NSMaxX(bf) <= capsuleRight + 1.0) {
        int delayMs = std::max(350, (int)std::ceil((2.1 - elapsed) * 1000.0));
        scheduleBlockerVerifyOrRecalibOnMain(delayMs, false);
      }
      return;
    }

    if (g_blocker_mode != BlockerMode::Active) return;
    if (handleActiveBlockerScreenChange(targetFrame, capsuleW)) return;

    double now = CFAbsoluteTimeGetCurrent();
    double elapsed = now - g_blocker_last_calib_time;
    if (!valid || bf.size.width < capsuleW - 8.0) {
      if (now < g_blocker_suspension.restoringUntil) {
        int remainingMs = std::max(50, (int)std::ceil((g_blocker_suspension.restoringUntil - now) * 1000.0));
        scheduleBlockerVerifyOrRecalibOnMain(remainingMs, false, true);
        return;
      }
      int delayMs = std::max(700, (int)std::ceil((6.1 - elapsed) * 1000.0));
      scheduleBlockerVerifyOrRecalibOnMain(delayMs, false);
      return;
    }
    g_blocker_suspension.restoringUntil = 0.0;

    double nextAnchor = NSMidX(bf) - screenOriginX;
    if (std::abs(nextAnchor - g_blocker_slot_anchor_x) >= 0.5) {
      g_blocker_slot_anchor_x = nextAnchor;
      notifyIslandAnchorChanged();
    }
    // Only recalibrate if the slot drifted substantially (> 96pt) AFTER settling (e.g. a wide item
    // like Nook appeared or closed). Comparing against g_blocker_settled_anchor_x guarantees no loop.
    if (std::abs(nextAnchor - g_blocker_settled_anchor_x) > 96.0) {
      int delayMs = std::max(650, (int)std::ceil((6.1 - elapsed) * 1000.0));
      scheduleBlockerVerifyOrRecalibOnMain(delayMs, false);
    }
  };
  NSNotificationCenter* nc = [NSNotificationCenter defaultCenter];
  g_blocker_move_obs = [nc addObserverForName:NSWindowDidMoveNotification object:win queue:[NSOperationQueue mainQueue] usingBlock:onWindowGeometry];
  g_blocker_resize_obs = [nc addObserverForName:NSWindowDidResizeNotification object:win queue:[NSOperationQueue mainQueue] usingBlock:onWindowGeometry];
  g_blocker_screen_obs = [nc addObserverForName:NSWindowDidChangeScreenNotification object:win queue:[NSOperationQueue mainQueue] usingBlock:onWindowGeometry];
}

static void enterSentinelMode(int gen, double screenOriginX, double screenTopY,
                              double screenWidth, double capsuleW, double capsuleRight) {
  if (gen != g_blocker_calib_gen) return;
  g_last_good_pref_pos = 0.0;
  g_has_blocker_slot_anchor = false;
  g_blocker_fail_retries = 0;
  g_blocker_last_calib_time = CFAbsoluteTimeGetCurrent();
  if (g_island_blocker_item) {
    g_island_blocker_item.length = 0.001;
    hideBlockerWindow();
    g_blocker_mode = BlockerMode::Sentinel;
    attachBlockerWindowObservers(gen, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight);
  } else {
    g_blocker_mode = BlockerMode::NeedsCalib;
  }
  notifyIslandAnchorChanged();
}

static void deferBlockerForSecondaryScreen(int gen, double screenOriginX, double screenTopY,
                                           double screenWidth, double capsuleW, double capsuleRight) {
  if (gen != g_blocker_calib_gen) return;
  g_blocker_last_calib_time = CFAbsoluteTimeGetCurrent();
  g_has_blocker_slot_anchor = false;
  g_blocker_mode = BlockerMode::NeedsCalib;
  if (g_island_blocker_item) {
    // Keep a 0.001pt invisible sentinel so NSWindowDidChangeScreenNotification / DidMove fires
    // immediately when active display focus returns to primary (even within the same app).
    g_island_blocker_item.length = 0.001;
    hideBlockerWindow();
    attachBlockerWindowObservers(gen, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight);
  }
  notifyIslandAnchorChanged();
}

static void commitSettledBlocker(int gen, double prefPos, double screenOriginX, double screenTopY,
                                 double screenWidth, double capsuleW, double capsuleRight, NSRect settledBf, bool settledValid,
                                 bool allowDelayedRetry = true) {
  if (gen != g_blocker_calib_gen) return;
  g_blocker_last_calib_time = CFAbsoluteTimeGetCurrent();
  if (settledValid && settledBf.size.width >= capsuleW - 8.0) {
    g_blocker_slot_anchor_x = NSMidX(settledBf) - screenOriginX;
    g_blocker_settled_anchor_x = g_blocker_slot_anchor_x;
    g_has_blocker_slot_anchor = true;
    g_last_good_pref_pos = prefPos;
    g_last_good_screen_w = screenWidth;
    g_blocker_fail_retries = 0;
    g_blocker_mode = BlockerMode::Active;
    attachBlockerWindowObservers(gen, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight);
  } else {
    removeBlockerItemOnMain();
    g_has_blocker_slot_anchor = false;
    g_blocker_mode = BlockerMode::NeedsCalib;
    if (allowDelayedRetry && !isScreenLockedOrOffConsole() && g_blocker_fail_retries < 2) {
      g_blocker_fail_retries++;
      scheduleBlockerVerifyOrRecalibOnMain(1500, false, true);
    }
  }
  notifyIslandAnchorChanged();
}

static void finalizeBlockerWidth(int gen, double prefPos, double screenOriginX, double screenTopY,
                                 double screenWidth, double capsuleLeft, double capsuleRight, double probeWidth,
                                 bool sawLeftOfRightEdge, NSRect bf) {
  if (gen != g_blocker_calib_gen) return;
  double rightEdge = NSMaxX(bf);
  double capsuleW = capsuleRight - capsuleLeft;

  // If every status item already sits to the right of the capsule even when the probe is pushed
  // all the way left, no menu bar icon overlaps the capsule — keep a 0.001pt invisible far-left
  // sentinel so NSWindowDidMoveNotification wakes calibration immediately if icons grow leftward.
  if (!sawLeftOfRightEdge && rightEdge >= capsuleRight + 4.0) {
    enterSentinelMode(gen, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight);
    return;
  }

  // Measure the actual NSStatusBarWindow padding (e.g. 16pt on macOS 27) so the reserved window frame
  // matches capsuleW 1:1 with zero exposed gap and zero neighbor overlap.
  double pad = std::clamp((double)bf.size.width - probeWidth, 0.0, 32.0);
  double targetLen = std::max(8.0, std::round(capsuleW - pad));
  if (g_island_blocker_item && g_island_blocker_item.length != targetLen) {
    g_island_blocker_item.length = targetLen;
  }

  pollBlockerFrame(gen, screenOriginX, screenTopY, screenWidth, capsuleW, rightEdge + 16.0, 0, ^(NSRect settledBf, bool settledValid) {
    if (gen != g_blocker_calib_gen) return;
    if (settledValid && g_island_blocker_item && std::abs(settledBf.size.width - capsuleW) >= 2.0) {
      double adjusted = std::clamp(std::round(g_island_blocker_item.length + (capsuleW - settledBf.size.width)), 8.0, capsuleW);
      if (std::abs(adjusted - g_island_blocker_item.length) >= 1.0) {
        g_island_blocker_item.length = adjusted;
        pollBlockerFrame(gen, screenOriginX, screenTopY, screenWidth, capsuleW, rightEdge + 16.0, 4, ^(NSRect finalBf, bool finalValid) {
          commitSettledBlocker(gen, prefPos, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight, finalBf, finalValid);
        });
        return;
      }
    }
    commitSettledBlocker(gen, prefPos, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight, settledBf, settledValid);
  });
}

static void runBlockerCalibStep(int gen, int step, double lo, double hi, double bestPos, double bestScore,
                                bool sawLeftOfRightEdge, double screenOriginX, double screenTopY,
                                double screenWidth, double capsuleLeft, double capsuleRight,
                                double leftMenuRightX, double probeWidth) {
  if (gen != g_blocker_calib_gen) return;
  double mid = std::round((lo + hi) * 0.5);
  double screenCenterX = (capsuleLeft + capsuleRight) * 0.5;
  double capsuleW = capsuleRight - capsuleLeft;
  createBlockerItemAtPos(mid, probeWidth);
  pollBlockerFrame(gen, screenOriginX, screenTopY, screenWidth, 0.0, 0.0, 0, ^(NSRect bf, bool valid) {
    if (gen != g_blocker_calib_gen) return;
    if (!valid) {
      if (isBlockerOnDifferentScreen(g_blocker_screen_frame)) {
        // Active menu bar is currently on a secondary display (separate Spaces); keep a 0.001pt invisible
        // watcher so returning to primary (even within the same app) wakes calibration immediately.
        deferBlockerForSecondaryScreen(gen, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight);
        return;
      }
      if (step < 8 && (hi - lo) >= 2.0) {
        // A hidden status-bar separator can push the probe offscreen without any visible overlap.
        runBlockerCalibStep(gen, step + 1, lo, mid, bestPos, bestScore, sawLeftOfRightEdge,
                            screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, leftMenuRightX, probeWidth);
        return;
      }
      if (bestScore < 1e8) {
        createBlockerItemAtPos(bestPos, probeWidth);
        pollBlockerFrame(gen, screenOriginX, screenTopY, screenWidth, 0.0, 0.0, 0, ^(NSRect finalBf, bool finalValid) {
          if (gen != g_blocker_calib_gen) return;
          if (finalValid) {
            finalizeBlockerWidth(gen, bestPos, screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, probeWidth, sawLeftOfRightEdge, finalBf);
          } else {
            commitSettledBlocker(gen, bestPos, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight, NSZeroRect, false);
          }
        });
      } else {
        commitSettledBlocker(gen, mid, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight, NSZeroRect, false);
      }
      return;
    }

    double rightEdge = NSMaxX(bf);
    double overshoot = rightEdge - capsuleRight;
    bool nextSawLeft = sawLeftOfRightEdge || (overshoot < -2.0);
    // Expanding the probe leftward to capsuleW places its center at (rightEdge - capsuleW/2).
    // Minimize distance to screenCenterX while keeping the expanded left edge clear of app menus.
    double estimatedCenter = rightEdge - capsuleW * 0.5;
    double distFromCenter = std::abs(estimatedCenter - screenCenterX);
    double estimatedLeft = rightEdge - capsuleW;
    double leftPenalty = (estimatedLeft < leftMenuRightX + 8.0) ? (500.0 + (leftMenuRightX + 8.0 - estimatedLeft) * 4.0) : 0.0;
    double score = distFromCenter + leftPenalty;
    double nextBestScore = bestScore;
    double nextBestPos = bestPos;
    if (score < nextBestScore - 0.5 || (std::abs(score - nextBestScore) <= 0.5 && mid < nextBestPos)) {
      nextBestScore = score;
      nextBestPos = mid;
    }

    if ((distFromCenter <= 6.0 && leftPenalty == 0.0) || step >= 8 || (hi - lo) < 2.0) {
      if (std::abs(mid - nextBestPos) >= 1.0) {
        createBlockerItemAtPos(nextBestPos, probeWidth);
        pollBlockerFrame(gen, screenOriginX, screenTopY, screenWidth, 0.0, 0.0, 0, ^(NSRect finalBf, bool finalValid) {
          if (gen != g_blocker_calib_gen) return;
          if (finalValid) {
            finalizeBlockerWidth(gen, nextBestPos, screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, probeWidth, nextSawLeft, finalBf);
          } else {
            commitSettledBlocker(gen, nextBestPos, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight, NSZeroRect, false);
          }
        });
      } else {
        finalizeBlockerWidth(gen, mid, screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, probeWidth, nextSawLeft, bf);
      }
      return;
    }
    // Larger Preferred Position pushes the NSStatusItem further left (smaller X); smaller pushes it right.
    bool pushLeft = (overshoot > 0.0) && (leftPenalty == 0.0);
    double nextLo = pushLeft ? mid : lo;
    double nextHi = pushLeft ? hi : mid;
    runBlockerCalibStep(gen, step + 1, nextLo, nextHi, nextBestPos, nextBestScore, nextSawLeft,
                        screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, leftMenuRightX, probeWidth);
  });
}

static void startBlockerCalibration(double screenOriginX, double screenTopY, double screenWidth,
                                    double screenCenterX, double capsuleW, double leftMenuRightX) {
  onMain(^{
    int gen = ++g_blocker_calib_gen;
    g_blocker_verify_gen++;
    g_blocker_suspension = {};
    g_blocker_pending_reset = false;
    g_blocker_pending_bypass = false;
    g_blocker_last_calib_time = CFAbsoluteTimeGetCurrent();
    if (isScreenLockedOrOffConsole()) {
      g_blocker_mode = BlockerMode::NeedsCalib;
      g_has_blocker_slot_anchor = false;
      removeBlockerItemOnMain();
      notifyIslandAnchorChanged();
      return;
    }
    g_blocker_mode = BlockerMode::Calibrating;
    clearBlockerDefaults();
    const double probeWidth = 16.0;
    double capsuleLeft = screenCenterX - capsuleW * 0.5;
    double capsuleRight = screenCenterX + capsuleW * 0.5;
    double lo = 20.0;
    double hi = std::max(lo + 200.0, screenWidth * 0.88);

    // Fast path: reuse the last verified Preferred Position for this screen width when still near center
    // (e.g., returning from fullscreen) so menu bar icons do not shuffle unnecessarily.
    if (g_last_good_pref_pos >= lo && g_last_good_pref_pos <= hi &&
        std::abs(g_last_good_screen_w - screenWidth) < 1.0) {
      double cachedPos = g_last_good_pref_pos;
      createBlockerItemAtPos(cachedPos, probeWidth);
      pollBlockerFrame(gen, screenOriginX, screenTopY, screenWidth, 0.0, 0.0, 0, ^(NSRect bf, bool valid) {
        if (gen != g_blocker_calib_gen) return;
        if (!valid && isBlockerOnDifferentScreen(g_blocker_screen_frame)) {
          deferBlockerForSecondaryScreen(gen, screenOriginX, screenTopY, screenWidth, capsuleW, capsuleRight);
          return;
        }
        if (valid) {
          double rightEdge = NSMaxX(bf);
          double estCenter = rightEdge - capsuleW * 0.5;
          double estLeft = rightEdge - capsuleW;
          if (std::abs(estCenter - screenCenterX) <= 24.0 && estLeft >= leftMenuRightX + 8.0 && rightEdge <= capsuleRight + 2.0) {
            finalizeBlockerWidth(gen, cachedPos, screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, probeWidth, rightEdge < capsuleRight - 2.0, bf);
            return;
          }
        }
        runBlockerCalibStep(gen, 1, lo, hi, screenWidth * 0.5, 1e9, false,
                            screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, leftMenuRightX, probeWidth);
      });
      return;
    }

    runBlockerCalibStep(gen, 1, lo, hi, screenWidth * 0.5, 1e9, false,
                        screenOriginX, screenTopY, screenWidth, capsuleLeft, capsuleRight, leftMenuRightX, probeWidth);
  });
}

static void scheduleBlockerVerifyOrRecalibOnMain(int delayMs, bool resetRetries, bool bypassCooldown) {
  if (!g_blocker_wanted) return;
  if (resetRetries) {
    g_blocker_fail_retries = 0;
    g_blocker_pending_reset = true;
  }
  if (bypassCooldown) g_blocker_pending_bypass = true;
  int verifyGen = ++g_blocker_verify_gen;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)delayMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (verifyGen != g_blocker_verify_gen || !g_blocker_wanted) return;
    bool effectiveReset = g_blocker_pending_reset;
    bool effectiveBypass = g_blocker_pending_bypass;
    g_blocker_pending_reset = false;
    g_blocker_pending_bypass = false;
    if (isScreenLockedOrOffConsole()) return;

    NSScreen* screen = NSScreen.screens.firstObject ?: [NSScreen mainScreen];
    if (!screen) return;
    if (@available(macOS 12.0, *)) {
      NSEdgeInsets insets = screen.safeAreaInsets;
      NSRect leftAux = screen.auxiliaryTopLeftArea;
      NSRect rightAux = screen.auxiliaryTopRightArea;
      if (insets.top > 0.0 && leftAux.size.width > 0.0 && rightAux.size.width > 0.0) {
        resetBlockerSlotOnMain();
        notifyIslandAnchorChanged();
        return;
      }
    }

    NSRect frame = screen.frame;
    double screenWidth = frame.size.width;
    double screenTopY = NSMaxY(frame);
    double screenCenterX = frame.origin.x + screenWidth * 0.5;
    double capsuleW = g_blocker_capsule_w;
    double capsuleRight = screenCenterX + capsuleW * 0.5;
    double now = CFAbsoluteTimeGetCurrent();

    auto recalibrate = ^{
      g_blocker_left_menu_right = measureLeftMenuRightX(frame, screenWidth);
      startBlockerCalibration(frame.origin.x, screenTopY, screenWidth, screenCenterX, capsuleW, g_blocker_left_menu_right);
    };

    if (!NSEqualRects(frame, g_blocker_screen_frame)) {
      g_blocker_screen_frame = frame;
      g_blocker_fail_retries = 0;
      g_has_blocker_slot_anchor = false;
      recalibrate();
      return;
    }

    if (g_blocker_mode == BlockerMode::Calibrating) return;

    if (g_blocker_mode == BlockerMode::NeedsCalib || g_blocker_mode == BlockerMode::None || !g_island_blocker_item) {
      if (g_island_blocker_item && isBlockerOnDifferentScreen(frame)) return;
      if (!effectiveReset && !effectiveBypass && (now - g_blocker_last_calib_time) < 8.0) return;
      recalibrate();
      return;
    }

    NSRect bf = NSZeroRect;
    bool valid = validBlockerWindowFrame(frame.origin.x, screenTopY, screenWidth, &bf);

    if (g_blocker_mode == BlockerMode::Sentinel) {
      if (!valid) {
        if (isBlockerOnDifferentScreen(frame)) return;
        if (effectiveReset || effectiveBypass || (now - g_blocker_last_calib_time) >= 4.0) {
          recalibrate();
        }
        return;
      }
      if (NSMaxX(bf) <= capsuleRight + 1.0 && (effectiveReset || effectiveBypass || (now - g_blocker_last_calib_time) >= 2.0)) {
        recalibrate();
      }
      return;
    }

    if (g_blocker_mode == BlockerMode::Active) {
      if (handleActiveBlockerScreenChange(frame, capsuleW)) return;
      hideBlockerWindow();
      if (!valid || bf.size.width < capsuleW - 8.0) {
        if (now < g_blocker_suspension.restoringUntil) {
          int remainingMs = std::max(50, (int)std::ceil((g_blocker_suspension.restoringUntil - now) * 1000.0));
          scheduleBlockerVerifyOrRecalibOnMain(remainingMs, false, true);
        } else if (effectiveReset || effectiveBypass || (now - g_blocker_last_calib_time) >= 6.0) {
          recalibrate();
        }
        return;
      }
      g_blocker_suspension.restoringUntil = 0.0;
      double nextAnchor = NSMidX(bf) - frame.origin.x;
      if (std::abs(nextAnchor - g_blocker_slot_anchor_x) >= 0.5) {
        g_blocker_slot_anchor_x = nextAnchor;
        notifyIslandAnchorChanged();
      }
      if (std::abs(nextAnchor - g_blocker_settled_anchor_x) > 96.0 &&
          (effectiveReset || effectiveBypass || (now - g_blocker_last_calib_time) >= 6.0)) {
        recalibrate();
      }
    }
  });
}

static napi_value startIslandAnchorWatch(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  napi_valuetype type;
  if (n != 1 || napi_typeof(e, args[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(e, nullptr, "island anchor watch callback required");
    return nullptr;
  }
  if (g_island_anchor_tsfn) {
    napi_release_threadsafe_function(g_island_anchor_tsfn, napi_tsfn_abort);
    g_island_anchor_tsfn = nullptr;
  }
  napi_value name;
  napi_create_string_utf8(e, "lasso-island-anchor-watch", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[0], nullptr, name, 1, 1, nullptr, nullptr, nullptr,
                                      callIslandAnchorJS, &g_island_anchor_tsfn) == napi_ok) {
    napi_unref_threadsafe_function(e, g_island_anchor_tsfn);
  }
  onMain(^{ ensureBlockerEnvObserversOnMain(); });
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static napi_value stopIslandAnchorWatch(napi_env e, napi_callback_info) {
  stopIslandBlocker();
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static napi_value notchGeometry(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  bool wantBlocker = true;
  if (n >= 1) {
    bool flag = true;
    if (napi_get_value_bool(e, args[0], &flag) == napi_ok) wantBlocker = flag;
  }
  napi_value obj;
  napi_create_object(e, &obj);
  bool hasNotch = false;
  double notchWidth = 156.0;
  double notchHeight = 28.0;
  double menuBarHeight = 28.0;
  double leftSafeWidth = 132.0;
  double rightSafeWidth = 56.0;
  double anchorX = 0.0;
  @autoreleasepool {
    NSScreen* screen = NSScreen.screens.firstObject ?: [NSScreen mainScreen];
    if (screen) {
      NSRect frame = screen.frame;
      NSRect visible = screen.visibleFrame;
      menuBarHeight = std::max(24.0, (double)(NSMaxY(frame) - NSMaxY(visible)));
      double screenWidth = frame.size.width;
      double screenCenterX = frame.origin.x + screenWidth / 2.0;
      // anchorX is relative to the primary display's left edge (frame.origin.x).
      anchorX = screenWidth / 2.0;

      bool physicalNotch = false;
      double notchLeftX = frame.origin.x + (screenWidth - notchWidth) / 2.0;
      double notchRightX = notchLeftX + notchWidth;
      if (@available(macOS 12.0, *)) {
        NSEdgeInsets insets = screen.safeAreaInsets;
        NSRect leftAux = screen.auxiliaryTopLeftArea;
        NSRect rightAux = screen.auxiliaryTopRightArea;
        if (insets.top > 0.0 && leftAux.size.width > 0.0 && rightAux.size.width > 0.0) {
          physicalNotch = true;
          notchLeftX = NSMaxX(leftAux);
          notchRightX = rightAux.origin.x;
          notchWidth = std::max(120.0, notchRightX - notchLeftX);
          notchHeight = (double)insets.top;
          menuBarHeight = std::max(menuBarHeight, notchHeight);
        }
      }

      double now = CFAbsoluteTimeGetCurrent();
      double leftMenuRightX = measureLeftMenuRightX(frame, screenWidth);

      if ((physicalNotch || !wantBlocker) &&
          (g_blocker_wanted || g_blocker_mode != BlockerMode::None || g_island_blocker_item != nil || !NSIsEmptyRect(g_blocker_screen_frame))) {
        onMain(^{ resetBlockerSlotOnMain(); });
      }
      if (physicalNotch) {
        // Approach 1 (Hardware Notch Display with active cutout): lock to physical notch center, expand left wing only (0px on right).
        hasNotch = true;
        double leftFree = (notchLeftX - 6.0) - (leftMenuRightX + 12.0);
        leftSafeWidth = std::clamp(leftFree, 140.0, 180.0);
        rightSafeWidth = 0.0;
        anchorX = ((notchLeftX + notchRightX) / 2.0) - frame.origin.x;
      } else {
        // Approach 2 (Continuous Menu Bar without active cutout — external monitor or 16:10 scaled mode):
        // Compact centered capsule (132 + 56 = 188pt). Calibrate the NSStatusItem blocker's right edge tightly
        // to capsuleRight and size its length in-place to match capsuleLeft so neither side wastes menu bar space.
        hasNotch = false;
        leftSafeWidth = 132.0;
        rightSafeWidth = 56.0;
        const double capsuleW = leftSafeWidth + rightSafeWidth;

        if (wantBlocker) {
          onMain(^{
            g_blocker_wanted = true;
            g_blocker_capsule_w = capsuleW;
            g_blocker_left_menu_right = leftMenuRightX;
            ensureBlockerEnvObserversOnMain();
            if (!NSEqualRects(frame, g_blocker_screen_frame) || g_blocker_mode == BlockerMode::None) {
              g_blocker_screen_frame = frame;
              g_blocker_fail_retries = 0;
              g_has_blocker_slot_anchor = false;
              startBlockerCalibration(frame.origin.x, NSMaxY(frame), screenWidth, screenCenterX, capsuleW, leftMenuRightX);
            } else if (g_blocker_mode == BlockerMode::NeedsCalib && !isScreenLockedOrOffConsole() &&
                       (!g_island_blocker_item || !isBlockerOnDifferentScreen(frame)) &&
                       (now - g_blocker_last_calib_time) >= 8.0) {
              startBlockerCalibration(frame.origin.x, NSMaxY(frame), screenWidth, screenCenterX, capsuleW, leftMenuRightX);
            }
          });
        }

        anchorX = (wantBlocker && g_has_blocker_slot_anchor) ? g_blocker_slot_anchor_x : (screenWidth / 2.0);
      }
    }
  }
  napi_value vHas;
  napi_get_boolean(e, hasNotch, &vHas);
  napi_set_named_property(e, obj, "hasNotch", vHas);
  prop(e, obj, "width", notchWidth);
  prop(e, obj, "height", notchHeight);
  prop(e, obj, "menuBarHeight", menuBarHeight);
  prop(e, obj, "leftSafeWidth", leftSafeWidth);
  prop(e, obj, "rightSafeWidth", rightSafeWidth);
  prop(e, obj, "anchorX", anchorX);
  return obj;
}

static bool isPrimaryDisplayFullscreen() {
  @autoreleasepool {
    NSScreen* primary = NSScreen.screens.firstObject ?: [NSScreen mainScreen];
    if (!primary) return false;
    NSRect frame = primary.frame;
    double screenW = frame.size.width;
    double screenH = frame.size.height;
    if (screenW <= 0.0 || screenH <= 0.0) return false;

    double notchTop = 0.0;
    if (@available(macOS 12.0, *)) {
      notchTop = std::max(0.0, (double)primary.safeAreaInsets.top);
    }

    pid_t selfPid = getpid();
    NSRunningApplication* front = NSWorkspace.sharedWorkspace.frontmostApplication;
    pid_t frontPid = front ? front.processIdentifier : 0;

    if (frontPid > 0 && frontPid != selfPid && AXIsProcessTrusted()) {
      AXUIElementRef appRef = AXUIElementCreateApplication(frontPid);
      AXUIElementSetMessagingTimeout(appRef, 0.12f);
      CFTypeRef winRef = nullptr;
      if (AXUIElementCopyAttributeValue(appRef, kAXFocusedWindowAttribute, &winRef) == kAXErrorSuccess && winRef) {
        CFTypeRef fsRef = nullptr;
        bool axFullscreen = false;
        if (AXUIElementCopyAttributeValue((AXUIElementRef)winRef, CFSTR("AXFullScreen"), &fsRef) == kAXErrorSuccess && fsRef) {
          axFullscreen = CFGetTypeID(fsRef) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)fsRef);
          CFRelease(fsRef);
        }
        if (axFullscreen) {
          CFTypeRef posRef = nullptr, sizeRef = nullptr;
          CGPoint p = CGPointZero;
          CGSize s = CGSizeZero;
          bool hasBounds = false;
          if (AXUIElementCopyAttributeValue((AXUIElementRef)winRef, kAXPositionAttribute, &posRef) == kAXErrorSuccess && posRef) {
            hasBounds = AXValueGetValue((AXValueRef)posRef, kAXValueTypeCGPoint, &p);
            CFRelease(posRef);
          }
          if (hasBounds && AXUIElementCopyAttributeValue((AXUIElementRef)winRef, kAXSizeAttribute, &sizeRef) == kAXErrorSuccess && sizeRef) {
            hasBounds = AXValueGetValue((AXValueRef)sizeRef, kAXValueTypeCGSize, &s);
            CFRelease(sizeRef);
          }
          if (hasBounds) {
            double cx = p.x + s.width * 0.5;
            double cy = p.y + s.height * 0.5;
            if (cx >= 0.0 && cx <= screenW && cy >= 0.0 && cy <= screenH) {
              CFRelease(winRef);
              CFRelease(appRef);
              return true;
            }
          }
        }
        CFRelease(winRef);
      }
      CFRelease(appRef);
    }

    double menuBarInset = (double)(NSMaxY(frame) - NSMaxY(primary.visibleFrame));
    bool menuBarHidden = menuBarInset < 18.0;

    NSArray* list = CFBridgingRelease(CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID
    ));
    for (NSDictionary* w in list) {
      pid_t pid = [w[(id)kCGWindowOwnerPID] intValue];
      if (pid <= 0 || pid == selfPid) continue;
      int layer = [w[(id)kCGWindowLayer] intValue];
      if (layer < 0 || layer > 1000) continue;
      // Ignore background overlays (e.g. UURemoteServer screen-sharing curtains) while the menu bar
      // is visible; only a frontmost window or a hidden-menubar fullscreen surface counts as fullscreen.
      if (pid != frontPid && !menuBarHidden) continue;
      if (layer < 24 && (pid != frontPid || !menuBarHidden)) continue;
      NSString* owner = w[(id)kCGWindowOwnerName];
      if (!owner ||
          [owner isEqualToString:@"Dock"] ||
          [owner isEqualToString:@"Window Server"] ||
          [owner isEqualToString:@"SystemUIServer"] ||
          [owner isEqualToString:@"Control Center"] ||
          [owner isEqualToString:@"ControlCenter"] ||
          [owner isEqualToString:@"Notification Center"] ||
          [owner isEqualToString:@"NotificationCenter"] ||
          [owner isEqualToString:@"Wallpaper"] ||
          [owner isEqualToString:@"Spotlight"] ||
          [owner isEqualToString:@"Finder"]) {
        continue;
      }
      NSNumber* alphaNum = w[(id)kCGWindowAlpha];
      if (alphaNum && [alphaNum doubleValue] <= 0.01) continue;

      CGRect r = CGRectZero;
      if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)w[(id)kCGWindowBounds], &r)) continue;
      if (r.origin.x > 2.0 || (r.origin.x + r.size.width) < screenW - 2.0) continue;

      bool coversFullHeight = (r.origin.y <= 2.0 && (r.origin.y + r.size.height) >= screenH - 2.0);
      bool coversBelowNotch = (notchTop > 0.0 && r.origin.y <= notchTop + 2.0 && (r.origin.y + r.size.height) >= screenH - 2.0);
      if (coversFullHeight || (layer >= 24 && coversBelowNotch)) return true;
    }
    return false;
  }
}

static void callFullscreenJS(napi_env env, napi_value cb, void*, void* data) {
  auto* state = (bool*)data;
  if (env && cb && state) {
    napi_value recv, val;
    napi_get_undefined(env, &recv);
    napi_get_boolean(env, *state, &val);
    napi_call_function(env, recv, cb, 1, &val, nullptr);
  }
  delete state;
}

static void checkFullscreenState(bool immediateExit = false) {
  if (!g_fullscreen_tsfn) return;
  int current = isPrimaryDisplayFullscreen() ? 1 : 0;
  if (current == 1) {
    g_fullscreen_exit_streak = 0;
  } else if (g_last_fullscreen_state == 1 && !immediateExit) {
    // Require 2 consecutive non-fullscreen polls to avoid flickering during video decode / brief OSD.
    if (++g_fullscreen_exit_streak < 2) return;
  } else {
    g_fullscreen_exit_streak = 0;
  }
  if (current == g_last_fullscreen_state) return;
  g_last_fullscreen_state = current;
  auto* payload = new bool(current == 1);
  if (napi_call_threadsafe_function(g_fullscreen_tsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
    delete payload;
  }
}

static void stopFullscreenMonitoring() {
  onMain(^{
    NSNotificationCenter* wsCenter = [NSWorkspace sharedWorkspace].notificationCenter;
    if (g_fullscreen_space_obs) [wsCenter removeObserver:g_fullscreen_space_obs];
    if (g_fullscreen_app_obs) [wsCenter removeObserver:g_fullscreen_app_obs];
    if (g_fullscreen_screen_obs) [[NSNotificationCenter defaultCenter] removeObserver:g_fullscreen_screen_obs];
    g_fullscreen_space_obs = g_fullscreen_app_obs = g_fullscreen_screen_obs = nil;
    if (g_fullscreen_timer) {
      dispatch_source_cancel(g_fullscreen_timer);
      g_fullscreen_timer = nil;
    }
    g_last_fullscreen_state = -1;
    g_fullscreen_exit_streak = 0;
    if (g_fullscreen_tsfn) {
      napi_release_threadsafe_function(g_fullscreen_tsfn, napi_tsfn_abort);
      g_fullscreen_tsfn = nullptr;
    }
  });
}

static napi_value startFullscreenWatch(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  napi_valuetype type;
  if (n != 1 || napi_typeof(e, args[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(e, nullptr, "fullscreen watch callback required");
    return nullptr;
  }
  stopFullscreenMonitoring();
  napi_value name;
  napi_create_string_utf8(e, "lasso-fullscreen-watch", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                      callFullscreenJS, &g_fullscreen_tsfn) != napi_ok) {
    napi_throw_error(e, nullptr, "Could not create fullscreen watch callback");
    return nullptr;
  }
  napi_unref_threadsafe_function(e, g_fullscreen_tsfn);

  onMain(^{
    NSNotificationCenter* wsCenter = [NSWorkspace sharedWorkspace].notificationCenter;
    auto handler = ^(NSNotification*) {
      checkFullscreenState(true);
    };
    g_fullscreen_space_obs = [wsCenter addObserverForName:NSWorkspaceActiveSpaceDidChangeNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:handler];
    g_fullscreen_app_obs = [wsCenter addObserverForName:NSWorkspaceDidActivateApplicationNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:handler];
    g_fullscreen_screen_obs = [[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidChangeScreenParametersNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:handler];

    g_fullscreen_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(g_fullscreen_timer, dispatch_time(DISPATCH_TIME_NOW, 1000 * NSEC_PER_MSEC), 1000 * NSEC_PER_MSEC, 250 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(g_fullscreen_timer, ^{
      checkFullscreenState(false);
    });
    dispatch_resume(g_fullscreen_timer);

    checkFullscreenState(true);
  });

  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static napi_value stopFullscreenWatch(napi_env e, napi_callback_info) {
  stopFullscreenMonitoring();
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static void callOutsideClickJS(napi_env env, napi_value cb, void*, void*) {
  if (env && cb) {
    napi_value recv;
    napi_get_undefined(env, &recv);
    napi_call_function(env, recv, cb, 0, nullptr, nullptr);
  }
}

static void stopOutsideClickMonitoring() {
  onMain(^{
    if (g_outside_global_monitor) {
      [NSEvent removeMonitor:g_outside_global_monitor];
      g_outside_global_monitor = nil;
    }
    if (g_outside_local_monitor) {
      [NSEvent removeMonitor:g_outside_local_monitor];
      g_outside_local_monitor = nil;
    }
    g_outside_click_window = nil;
    if (g_outside_click_tsfn) {
      napi_release_threadsafe_function(g_outside_click_tsfn, napi_tsfn_abort);
      g_outside_click_tsfn = nullptr;
    }
  });
}

static napi_value startOutsideClickWatch(napi_env e, napi_callback_info info) {
  size_t n = 2;
  napi_value args[2];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  void* bytes = nullptr;
  size_t length = 0;
  napi_valuetype cbType;
  if (n != 2 ||
      napi_get_buffer_info(e, args[0], &bytes, &length) != napi_ok ||
      length < sizeof(void*) ||
      napi_typeof(e, args[1], &cbType) != napi_ok ||
      cbType != napi_function) {
    napi_throw_type_error(e, nullptr, "window handle and outside click callback required");
    return nullptr;
  }
  stopOutsideClickMonitoring();
  NSWindow* targetWin = nil;
  @autoreleasepool {
    targetWin = ((__bridge NSView*)(*(void**)bytes)).window;
  }
  if (!targetWin) {
    napi_value undefined;
    napi_get_undefined(e, &undefined);
    return undefined;
  }
  napi_value name;
  napi_create_string_utf8(e, "lasso-outside-click-watch", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[1], nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                      callOutsideClickJS, &g_outside_click_tsfn) != napi_ok) {
    napi_throw_error(e, nullptr, "Could not create outside click callback");
    return nullptr;
  }
  napi_unref_threadsafe_function(e, g_outside_click_tsfn);
  onMain(^{
    g_outside_click_window = targetWin;
    NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown | NSEventMaskOtherMouseDown;
    g_outside_global_monitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask handler:^(NSEvent*) {
      NSWindow* win = g_outside_click_window;
      if (win && !win.ignoresMouseEvents && NSPointInRect(NSEvent.mouseLocation, win.frame)) {
        return;
      }
      if (g_outside_click_tsfn) {
        napi_call_threadsafe_function(g_outside_click_tsfn, nullptr, napi_tsfn_nonblocking);
      }
    }];
    g_outside_local_monitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask handler:^NSEvent*(NSEvent* event) {
      NSWindow* win = g_outside_click_window;
      if (win && event.window != win && g_outside_click_tsfn) {
        napi_call_threadsafe_function(g_outside_click_tsfn, nullptr, napi_tsfn_nonblocking);
      }
      return event;
    }];
  });
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

static napi_value stopOutsideClickWatch(napi_env e, napi_callback_info) {
  stopOutsideClickMonitoring();
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

/** Keeps the window in place during Mission Control and out of Cmd-` cycling; Electron exposes neither behavior. */
static napi_value setStationaryWindow(napi_env e, napi_callback_info info) {
  size_t n = 2;
  napi_value args[2];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  bool visibleOnFullScreen = false;
  if (n >= 2) {
    bool flag = false;
    if (napi_get_value_bool(e, args[1], &flag) == napi_ok) visibleOnFullScreen = flag;
  }
  void* bytes = nullptr;
  size_t length = 0;
  if (n >= 1 && napi_get_buffer_info(e, args[0], &bytes, &length) == napi_ok && length >= sizeof(void*)) {
    @autoreleasepool {
      NSWindow* win = ((__bridge NSView*)(*(void**)bytes)).window;
      // AppKit allows one behavior per group, and Chromium marks every top-level window Managed.
      NSWindowCollectionBehavior behavior = win.collectionBehavior & ~(NSWindowCollectionBehaviorManaged |
                                                                       NSWindowCollectionBehaviorTransient |
                                                                       NSWindowCollectionBehaviorParticipatesInCycle |
                                                                       NSWindowCollectionBehaviorFullScreenAuxiliary);
      if (visibleOnFullScreen) behavior |= NSWindowCollectionBehaviorFullScreenAuxiliary;
      win.collectionBehavior = behavior | NSWindowCollectionBehaviorStationary | NSWindowCollectionBehaviorIgnoresCycle;
    }
  }
  napi_value undefined;
  napi_get_undefined(e, &undefined);
  return undefined;
}

// ───────────────────────── Native Hold-HotKey & Trackpad Pinch Engine ─────────────────────────

static constexpr OSType kLassoNativeHotKeySig = 0x4C53484B; // 'LSHK'
static constexpr CGEventType kGestureEventType = static_cast<CGEventType>(29); // NSEventTypeGesture
static constexpr CGEventField kFieldGestureHIDType = static_cast<CGEventField>(110);
static constexpr CGEventField kFieldGestureZoomValue = static_cast<CGEventField>(113);
static constexpr CGEventField kFieldGesturePhase = static_cast<CGEventField>(132);
static constexpr int64_t kHIDTypeZoom = 8;        // kIOHIDEventTypeZoom
static constexpr int64_t kHIDTypeSmartZoom = 22;  // kIOHIDEventTypeZoomToggle
static constexpr int64_t kPinchPhaseBegan = 1;
static constexpr int64_t kPinchPhaseChanged = 2;
static constexpr int64_t kPinchPhaseEnded = 4;

struct NativeHotKeyEvent {
  uint32_t id;
  bool pressed;
};

static napi_threadsafe_function g_hotkey_tsfn = nullptr;
static EventHandlerRef g_hotkey_handler = nullptr;
static std::unordered_map<uint32_t, EventHotKeyRef> g_hotkey_refs;
static id g_pinch_sleep_obs = nil;
static id g_pinch_resign_obs = nil;

static bool g_pinch_active = false;
static uint32_t g_pinch_active_hotkey_id = 0;
static uint32_t g_pinch_owner_hotkey_id = 0;
static double g_pinch_active_direction = 0.0;
static uint64_t g_pinch_required_cg_flags = 0;
static uint64_t g_pinch_burst_gen = 0;
static uint64_t g_pinch_repeat_gen = 0;
static CFAbsoluteTime g_pinch_burst_end_time = 0;
static CFAbsoluteTime g_pinch_idle_deadline = 0;
static dispatch_source_t g_pinch_repeat_timer = nil;
static dispatch_source_t g_pinch_idle_timer = nil;

static bool isScreenLockedNow() {
  CFDictionaryRef dict = CGSessionCopyCurrentDictionary();
  if (!dict) return false;
  bool locked = false;
  CFTypeRef val = CFDictionaryGetValue(dict, CFSTR("CGSSessionScreenIsLocked"));
  if (val) {
    if (CFGetTypeID(val) == CFBooleanGetTypeID()) {
      locked = CFBooleanGetValue(static_cast<CFBooleanRef>(val));
    } else if (CFGetTypeID(val) == CFNumberGetTypeID()) {
      int n = 0;
      if (CFNumberGetValue(static_cast<CFNumberRef>(val), kCFNumberIntType, &n)) locked = (n != 0);
    }
  }
  CFRelease(dict);
  return locked;
}

static NSString* bundleIdUnderCursor() {
  CGEventRef probe = CGEventCreate(nullptr);
  if (probe) {
    CGPoint cursor = CGEventGetLocation(probe);
    CFRelease(probe);
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    if (list) {
      NSArray* wins = (__bridge_transfer NSArray*)list;
      for (NSDictionary* win in wins) {
        NSNumber* layerNum = win[(__bridge NSString*)kCGWindowLayer];
        if (layerNum && layerNum.intValue != 0) continue;
        NSDictionary* boundsDict = win[(__bridge NSString*)kCGWindowBounds];
        CGRect rect = CGRectZero;
        if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) continue;
        if (!CGRectContainsPoint(rect, cursor)) continue;
        NSNumber* pidNum = win[(__bridge NSString*)kCGWindowOwnerPID];
        if (!pidNum) continue;
        NSRunningApplication* app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pidNum.intValue];
        if (app.bundleIdentifier.length > 0) return app.bundleIdentifier;
      }
    }
  }
  return NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier;
}

static bool isChromiumBundle(NSString* bundleId) {
  if (!bundleId || bundleId.length == 0) return false;
  static NSArray<NSString*>* const prefixes = @[
    @"com.google.Chrome",
    @"org.chromium.Chromium",
    @"company.thebrowser.Browser",
    @"com.operasoftware.Opera",
    @"com.microsoft.edgemac",
    @"com.vivaldi.Vivaldi",
    @"com.brave.Browser",
    @"com.valvesoftware.steam"
  ];
  for (NSString* item in prefixes) {
    if ([bundleId containsString:item]) return true;
  }
  return false;
}

static void stopPinchRepeatTimerOnMain() {
  g_pinch_repeat_gen++;
  if (g_pinch_repeat_timer) {
    dispatch_source_cancel(g_pinch_repeat_timer);
    g_pinch_repeat_timer = nil;
  }
}

static void stopPinchIdleTimerOnMain() {
  if (g_pinch_idle_timer) {
    dispatch_source_cancel(g_pinch_idle_timer);
    g_pinch_idle_timer = nil;
  }
  g_pinch_idle_deadline = 0;
}

static void resetPinchStateWithoutPostingOnMain() {
  g_pinch_burst_gen++;
  stopPinchRepeatTimerOnMain();
  stopPinchIdleTimerOnMain();
  g_pinch_active = false;
  g_pinch_active_hotkey_id = 0;
  g_pinch_owner_hotkey_id = 0;
  g_pinch_active_direction = 0.0;
  g_pinch_required_cg_flags = 0;
  g_pinch_burst_end_time = 0;
}

static void postMagnifyGestureOnMain(int64_t phase, double magnification) {
  if (isScreenLockedNow() || !AXIsProcessTrusted()) {
    resetPinchStateWithoutPostingOnMain();
    return;
  }
  // Never emit hidType 61/62 (beginGesture/endGesture), which triggers SkyLight WSGestureEventProcessor assert on macOS 27.
  CGEventRef ev = CGEventCreate(nullptr);
  if (!ev) return;
  CGEventSetTimestamp(ev, static_cast<CGEventTimestamp>(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)));
  CGEventSetType(ev, kGestureEventType);
  CGEventSetFlags(ev, static_cast<CGEventFlags>(0));
  CGEventSetIntegerValueField(ev, kFieldGestureHIDType, kHIDTypeZoom);
  CGEventSetIntegerValueField(ev, kFieldGesturePhase, phase);
  CGEventSetDoubleValueField(ev, kFieldGestureZoomValue, magnification);
  CGEventPost(kCGSessionEventTap, ev);
  CFRelease(ev);
}

static void endPinchGestureIfNeededOnMain() {
  g_pinch_burst_gen++;
  stopPinchRepeatTimerOnMain();
  stopPinchIdleTimerOnMain();
  g_pinch_active_hotkey_id = 0;
  g_pinch_owner_hotkey_id = 0;
  g_pinch_active_direction = 0.0;
  g_pinch_required_cg_flags = 0;
  g_pinch_burst_end_time = 0;
  if (g_pinch_active) {
    g_pinch_active = false;
    postMagnifyGestureOnMain(kPinchPhaseEnded, 0.0);
  }
}

static void schedulePinchIdleEndOnMain() {
  stopPinchIdleTimerOnMain();
  CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
  CFAbsoluteTime baseEnd = std::max(now, g_pinch_burst_end_time);
  g_pinch_idle_deadline = baseEnd + 0.45;

  dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_MSEC), 30 * NSEC_PER_MSEC, 5 * NSEC_PER_MSEC);
  dispatch_source_set_event_handler(timer, ^{
    if (!g_pinch_active || g_pinch_active_hotkey_id != 0) {
      stopPinchIdleTimerOnMain();
      return;
    }
    CFAbsoluteTime cur = CFAbsoluteTimeGetCurrent();
    if (cur < g_pinch_burst_end_time) return;
    CGEventFlags liveFlags = CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState);
    bool modifiersReleased = (g_pinch_required_cg_flags == 0) ||
                             ((static_cast<uint64_t>(liveFlags) & g_pinch_required_cg_flags) != g_pinch_required_cg_flags);
    bool expired = (cur >= g_pinch_idle_deadline);
    if (modifiersReleased || expired) {
      endPinchGestureIfNeededOnMain();
    }
  });
  g_pinch_idle_timer = timer;
  dispatch_resume(timer);
}

static void callNativeHotKeyJS(napi_env env, napi_value js_cb, void*, void* data) {
  auto* ev = static_cast<NativeHotKeyEvent*>(data);
  if (env && js_cb && ev) {
    napi_value obj, idVal, kindVal, recv;
    napi_create_object(env, &obj);
    napi_create_uint32(env, ev->id, &idVal);
    napi_create_string_utf8(env, ev->pressed ? "pressed" : "released", NAPI_AUTO_LENGTH, &kindVal);
    napi_set_named_property(env, obj, "id", idVal);
    napi_set_named_property(env, obj, "kind", kindVal);
    napi_get_undefined(env, &recv);
    napi_call_function(env, recv, js_cb, 1, &obj, nullptr);
  }
  delete ev;
}

static OSStatus nativeHotKeyCarbonHandler(EventHandlerCallRef, EventRef event, void*) {
  EventHotKeyID hotKeyID = {0, 0};
  OSStatus status = GetEventParameter(
      event,
      kEventParamDirectObject,
      typeEventHotKeyID,
      nullptr,
      sizeof(EventHotKeyID),
      nullptr,
      &hotKeyID);
  if (status != noErr || hotKeyID.signature != kLassoNativeHotKeySig) {
    return eventNotHandledErr;
  }
  if (!g_hotkey_tsfn) return noErr;
  bool pressed = (GetEventKind(event) == kEventHotKeyPressed);
  auto* ev = new NativeHotKeyEvent{hotKeyID.id, pressed};
  if (napi_call_threadsafe_function(g_hotkey_tsfn, ev, napi_tsfn_nonblocking) != napi_ok) delete ev;
  return noErr;
}

static void stopNativeHotKeyMonitoring() {
  onMain(^{
    endPinchGestureIfNeededOnMain();
    for (auto& kv : g_hotkey_refs) {
      if (kv.second) UnregisterEventHotKey(kv.second);
    }
    g_hotkey_refs.clear();
    if (g_hotkey_handler) {
      RemoveEventHandler(g_hotkey_handler);
      g_hotkey_handler = nullptr;
    }
    NSNotificationCenter* wsCenter = NSWorkspace.sharedWorkspace.notificationCenter;
    if (g_pinch_sleep_obs) {
      [wsCenter removeObserver:g_pinch_sleep_obs];
      g_pinch_sleep_obs = nil;
    }
    if (g_pinch_resign_obs) {
      [wsCenter removeObserver:g_pinch_resign_obs];
      g_pinch_resign_obs = nil;
    }
    if (g_hotkey_tsfn) {
      napi_release_threadsafe_function(g_hotkey_tsfn, napi_tsfn_abort);
      g_hotkey_tsfn = nullptr;
    }
  });
}

static napi_value startNativeHotKeyWatch(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  napi_valuetype type;
  if (n != 1 || napi_typeof(e, args[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(e, nullptr, "native hotkey callback required");
    return nullptr;
  }
  stopNativeHotKeyMonitoring();
  napi_value name;
  napi_create_string_utf8(e, "lasso-native-hotkey", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                    callNativeHotKeyJS, &g_hotkey_tsfn) != napi_ok) {
    napi_throw_error(e, nullptr, "Could not create native hotkey callback");
    return nullptr;
  }
  napi_unref_threadsafe_function(e, g_hotkey_tsfn);
  onMain(^{
    EventTypeSpec specs[2] = {
      {kEventClassKeyboard, kEventHotKeyPressed},
      {kEventClassKeyboard, kEventHotKeyReleased}
    };
    InstallEventHandler(GetApplicationEventTarget(), nativeHotKeyCarbonHandler, 2, specs, nullptr, &g_hotkey_handler);
    NSNotificationCenter* wsCenter = NSWorkspace.sharedWorkspace.notificationCenter;
    g_pinch_sleep_obs = [wsCenter addObserverForName:NSWorkspaceScreensDidSleepNotification
                                              object:nil
                                               queue:NSOperationQueue.mainQueue
                                          usingBlock:^(NSNotification*) { resetPinchStateWithoutPostingOnMain(); }];
    g_pinch_resign_obs = [wsCenter addObserverForName:NSWorkspaceSessionDidResignActiveNotification
                                               object:nil
                                                queue:NSOperationQueue.mainQueue
                                           usingBlock:^(NSNotification*) { resetPinchStateWithoutPostingOnMain(); }];
  });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value stopNativeHotKeyWatch(napi_env e, napi_callback_info) {
  stopNativeHotKeyMonitoring();
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value registerNativeHotKey(napi_env e, napi_callback_info info) {
  size_t n = 3;
  napi_value args[3];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  uint32_t id = 0, keyCode = 0, carbonModifiers = 0;
  if (n < 3 ||
      napi_get_value_uint32(e, args[0], &id) != napi_ok ||
      napi_get_value_uint32(e, args[1], &keyCode) != napi_ok ||
      napi_get_value_uint32(e, args[2], &carbonModifiers) != napi_ok) {
    napi_value f;
    napi_get_boolean(e, false, &f);
    return f;
  }
  __block bool ok = false;
  onMain(^{
    auto it = g_hotkey_refs.find(id);
    if (it != g_hotkey_refs.end()) {
      if (it->second) UnregisterEventHotKey(it->second);
      g_hotkey_refs.erase(it);
    }
    EventHotKeyRef ref = nullptr;
    EventHotKeyID hotKeyID = {kLassoNativeHotKeySig, id};
    OSStatus status = RegisterEventHotKey(keyCode, carbonModifiers, hotKeyID, GetApplicationEventTarget(), kEventHotKeyExclusive, &ref);
    if (status == noErr && ref) {
      g_hotkey_refs[id] = ref;
      ok = true;
    }
  });
  napi_value res;
  napi_get_boolean(e, ok, &res);
  return res;
}

static napi_value unregisterNativeHotKey(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  uint32_t id = 0;
  if (n >= 1 && napi_get_value_uint32(e, args[0], &id) == napi_ok) {
    onMain(^{
      if (g_pinch_active && (g_pinch_active_hotkey_id == id || g_pinch_owner_hotkey_id == id)) {
        endPinchGestureIfNeededOnMain();
      }
      auto it = g_hotkey_refs.find(id);
      if (it != g_hotkey_refs.end()) {
        if (it->second) UnregisterEventHotKey(it->second);
        g_hotkey_refs.erase(it);
      }
    });
  }
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value pinchZoomPressed(napi_env e, napi_callback_info info) {
  size_t n = 3;
  napi_value args[3];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  double direction = 1.0;
  uint32_t hotKeyId = 0;
  double cgFlagsDouble = 0.0;
  if (n >= 1) napi_get_value_double(e, args[0], &direction);
  if (n >= 2) napi_get_value_uint32(e, args[1], &hotKeyId);
  if (n >= 3) napi_get_value_double(e, args[2], &cgFlagsDouble);
  uint64_t requiredCGFlags = cgFlagsDouble > 0 ? static_cast<uint64_t>(cgFlagsDouble) : 0ULL;

  __block bool ok = false;
  onMain(^{
    if (isScreenLockedNow()) {
      ok = true;
      return;
    }
    if (!AXIsProcessTrusted()) {
      ok = false;
      return;
    }
    ok = true;

    stopPinchIdleTimerOnMain();
    stopPinchRepeatTimerOnMain();
    g_pinch_burst_gen++;
    uint64_t burstGen = g_pinch_burst_gen;

    std::vector<std::pair<double, double>> frames;
    double cursorDelay = 0.0;

    if (!g_pinch_active) {
      NSString* targetBundle = bundleIdUnderCursor();
      postMagnifyGestureOnMain(kPinchPhaseBegan, 0.0);
      g_pinch_active = true;
      cursorDelay = 0.008;

      // Chromium requires accumulated scale > 1.5 (zoom-in) or < 0.667 (zoom-out)
      // delivered in small incremental frames (RenderWidgetHostViewMac::PinchEvent).
      if (isChromiumBundle(targetBundle)) {
        const int kickCount = 8;
        const double kickDelta = direction > 0 ? 0.055 : -0.052;
        for (int i = 0; i < kickCount; i++) {
          frames.push_back({cursorDelay, kickDelta});
          cursorDelay += 0.007;
        }
      }
    }

    g_pinch_active_hotkey_id = hotKeyId;
    g_pinch_owner_hotkey_id = hotKeyId;
    g_pinch_active_direction = direction;
    g_pinch_required_cg_flags = requiredCGFlags;

    const int stepFrames = 4;
    const double perFrameDelta = (direction * 0.18) / static_cast<double>(stepFrames);
    for (int i = 0; i < stepFrames; i++) {
      frames.push_back({cursorDelay, perFrameDelta});
      cursorDelay += 0.010;
    }

    g_pinch_burst_end_time = CFAbsoluteTimeGetCurrent() + cursorDelay + 0.015;

    for (const auto& entry : frames) {
      double delay = entry.first;
      double delta = entry.second;
      if (delay <= 0.0) {
        if (g_pinch_active && burstGen == g_pinch_burst_gen) {
          postMagnifyGestureOnMain(kPinchPhaseChanged, delta);
        }
      } else {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, static_cast<int64_t>(delay * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
          if (g_pinch_active && burstGen == g_pinch_burst_gen) {
            postMagnifyGestureOnMain(kPinchPhaseChanged, delta);
          }
        });
      }
    }

    double repeatDelay = std::max(0.26, cursorDelay + 0.05);
    uint64_t repeatGen = g_pinch_repeat_gen;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, static_cast<int64_t>(repeatDelay * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      if (repeatGen != g_pinch_repeat_gen || !g_pinch_active || g_pinch_active_hotkey_id != hotKeyId) return;
      if (g_pinch_repeat_timer) {
        dispatch_source_cancel(g_pinch_repeat_timer);
        g_pinch_repeat_timer = nil;
      }
      dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
      dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 0), 24 * NSEC_PER_MSEC, 4 * NSEC_PER_MSEC);
      dispatch_source_set_event_handler(timer, ^{
        if (!g_pinch_active || g_pinch_active_hotkey_id != hotKeyId) {
          stopPinchRepeatTimerOnMain();
          return;
        }
        postMagnifyGestureOnMain(kPinchPhaseChanged, g_pinch_active_direction * 0.045);
      });
      g_pinch_repeat_timer = timer;
      dispatch_resume(timer);
    });
  });

  napi_value res;
  napi_get_boolean(e, ok, &res);
  return res;
}

static napi_value pinchZoomReleased(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  uint32_t hotKeyId = 0;
  if (n >= 1 && napi_get_value_uint32(e, args[0], &hotKeyId) == napi_ok) {
    onMain(^{
      if (g_pinch_active_hotkey_id != hotKeyId) return;
      stopPinchRepeatTimerOnMain();
      g_pinch_active_hotkey_id = 0;
      g_pinch_active_direction = 0.0;
      if (!g_pinch_active) return;
      schedulePinchIdleEndOnMain();
    });
  }
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value smartZoom(napi_env e, napi_callback_info) {
  __block bool ok = false;
  onMain(^{
    if (isScreenLockedNow()) {
      ok = true;
      return;
    }
    if (!AXIsProcessTrusted()) {
      ok = false;
      return;
    }
    ok = true;
    endPinchGestureIfNeededOnMain();
    CGEventRef ev = CGEventCreate(nullptr);
    if (!ev) return;
    CGEventSetTimestamp(ev, static_cast<CGEventTimestamp>(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)));
    CGEventSetType(ev, kGestureEventType);
    CGEventSetFlags(ev, static_cast<CGEventFlags>(0));
    CGEventSetIntegerValueField(ev, kFieldGestureHIDType, kHIDTypeSmartZoom);
    CGEventPost(kCGSessionEventTap, ev);
    CFRelease(ev);
  });
  napi_value res;
  napi_get_boolean(e, ok, &res);
  return res;
}

static napi_value resetPinchZoom(napi_env e, napi_callback_info) {
  onMain(^{
    endPinchGestureIfNeededOnMain();
  });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

// ───────────────────────── Non-Activating ActionBar Click Shield (NSPanel) ─────────────────────────

struct ActionBarShieldEvent {
  std::string type;
  double x;
  double y;
  int clickCount;
};

static napi_threadsafe_function g_action_bar_shield_tsfn = nullptr;
static NSPanel* g_action_bar_shield_panel = nil;

static void callActionBarShieldJS(napi_env env, napi_value cb, void*, void* data) {
  auto* ev = (ActionBarShieldEvent*)data;
  if (env && cb) {
    napi_value obj, t, xv, yv, cv, undef;
    napi_create_object(env, &obj);
    napi_create_string_utf8(env, ev->type.c_str(), NAPI_AUTO_LENGTH, &t);
    napi_create_double(env, ev->x, &xv);
    napi_create_double(env, ev->y, &yv);
    napi_create_int32(env, ev->clickCount, &cv);
    napi_set_named_property(env, obj, "type", t);
    napi_set_named_property(env, obj, "x", xv);
    napi_set_named_property(env, obj, "y", yv);
    napi_set_named_property(env, obj, "clickCount", cv);
    napi_get_undefined(env, &undef);
    napi_call_function(env, undef, cb, 1, &obj, nullptr);
  }
  delete ev;
}

static void emitActionBarShieldEvent(const char* type, NSView* view, NSEvent* event) {
  if (!g_action_bar_shield_tsfn) return;
  NSPoint pt = [view convertPoint:event.locationInWindow fromView:nil];
  double y = view.bounds.size.height - pt.y;
  int clicks = (event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeLeftMouseUp)
    ? std::max(1, (int)event.clickCount)
    : 0;
  auto* ev = new ActionBarShieldEvent{type, pt.x, y, clicks};
  if (napi_call_threadsafe_function(g_action_bar_shield_tsfn, ev, napi_tsfn_nonblocking) != napi_ok) {
    delete ev;
  }
}

@interface LassoActionBarShieldView : NSView
@property (nonatomic, strong) NSTrackingArea* trackingArea;
@end

@implementation LassoActionBarShieldView
- (BOOL)acceptsFirstMouse:(NSEvent*)event { return YES; }
- (void)updateTrackingAreas {
  [super updateTrackingAreas];
  if (self.trackingArea) [self removeTrackingArea:self.trackingArea];
  self.trackingArea = [[NSTrackingArea alloc] initWithRect:self.bounds
    options:(NSTrackingMouseEnteredAndExited | NSTrackingMouseMoved | NSTrackingActiveAlways | NSTrackingInVisibleRect)
    owner:self
    userInfo:nil];
  [self addTrackingArea:self.trackingArea];
}
- (void)mouseEntered:(NSEvent*)event { emitActionBarShieldEvent("mouseEnter", self, event); }
- (void)mouseExited:(NSEvent*)event { emitActionBarShieldEvent("mouseLeave", self, event); }
- (void)mouseMoved:(NSEvent*)event { emitActionBarShieldEvent("mouseMove", self, event); }
- (void)mouseDown:(NSEvent*)event { emitActionBarShieldEvent("mouseDown", self, event); }
- (void)mouseUp:(NSEvent*)event { emitActionBarShieldEvent("mouseUp", self, event); }
@end

static NSRect cocoaRectFromElectronTopLeft(double x, double y, double w, double h) {
  CGFloat primaryH = 0;
  NSArray<NSScreen*>* screens = NSScreen.screens;
  if (screens.count > 0) primaryH = screens[0].frame.size.height;
  return NSMakeRect(x, primaryH - y - h, w, h);
}

static void stopActionBarShieldInternal() {
  onMain(^{
    if (g_action_bar_shield_panel) {
      [g_action_bar_shield_panel orderOut:nil];
      [g_action_bar_shield_panel close];
      g_action_bar_shield_panel = nil;
    }
    if (g_action_bar_shield_tsfn) {
      napi_release_threadsafe_function(g_action_bar_shield_tsfn, napi_tsfn_abort);
      g_action_bar_shield_tsfn = nullptr;
    }
  });
}

static napi_value startActionBarShield(napi_env e, napi_callback_info info) {
  size_t n = 1;
  napi_value args[1];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  napi_valuetype type = napi_undefined;
  if (n != 1 || napi_typeof(e, args[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(e, nullptr, "action bar shield callback required");
    return nullptr;
  }
  stopActionBarShieldInternal();
  napi_value name;
  napi_create_string_utf8(e, "lasso-action-bar-shield", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(e, args[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr,
                                      callActionBarShieldJS, &g_action_bar_shield_tsfn) != napi_ok) {
    napi_throw_error(e, nullptr, "Could not create action bar shield callback");
    return nullptr;
  }
  napi_unref_threadsafe_function(e, g_action_bar_shield_tsfn);
  onMain(^{
    NSPanel* panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 10, 10)
      styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
      backing:NSBackingStoreBuffered
      defer:NO];
    panel.opaque = NO;
    // Non-zero sub-pixel alpha ensures WindowServer hit-tests the panel without changing rendered pixels.
    panel.backgroundColor = [NSColor colorWithWhite:0.0 alpha:0.001];
    panel.hasShadow = NO;
    // Set floatingPanel before level because -[NSPanel setFloatingPanel:YES] resets level to NSFloatingWindowLevel.
    panel.floatingPanel = YES;
    panel.level = kCGScreenSaverWindowLevel + 2;
    panel.becomesKeyOnlyIfNeeded = YES;
    panel.hidesOnDeactivate = NO;
    panel.acceptsMouseMovedEvents = YES;
    panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                               NSWindowCollectionBehaviorFullScreenAuxiliary |
                               NSWindowCollectionBehaviorStationary |
                               NSWindowCollectionBehaviorIgnoresCycle;
    panel.contentView = [[LassoActionBarShieldView alloc] initWithFrame:NSMakeRect(0, 0, 10, 10)];
    g_action_bar_shield_panel = panel;
  });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value setActionBarShield(napi_env e, napi_callback_info info) {
  size_t n = 5;
  napi_value args[5];
  napi_get_cb_info(e, info, &n, args, nullptr, nullptr);
  bool visible = false;
  double x = 0, y = 0, w = 0, h = 0;
  if (n >= 1) napi_get_value_bool(e, args[0], &visible);
  if (visible && n >= 5) {
    napi_get_value_double(e, args[1], &x);
    napi_get_value_double(e, args[2], &y);
    napi_get_value_double(e, args[3], &w);
    napi_get_value_double(e, args[4], &h);
  }
  onMain(^{
    if (!g_action_bar_shield_panel) return;
    if (visible && w > 0 && h > 0) {
      [g_action_bar_shield_panel setFrame:cocoaRectFromElectronTopLeft(x, y, w, h) display:NO];
      [g_action_bar_shield_panel orderFrontRegardless];
    } else {
      [g_action_bar_shield_panel orderOut:nil];
    }
  });
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value stopActionBarShield(napi_env e, napi_callback_info) {
  stopActionBarShieldInternal();
  napi_value result;
  napi_get_undefined(e, &result);
  return result;
}

static napi_value init(napi_env e,napi_value exports){
  napi_property_descriptor d[]={
    {"query",nullptr,query,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"windows",nullptr,windows,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"windowOnScreen",nullptr,windowOnScreen,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"requestScreen",nullptr,requestScreen,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"paste",nullptr,paste,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"pasteboardMeta",nullptr,pasteboardMeta,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"pasteboardRich",nullptr,pasteboardRich,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"activateProcess",nullptr,activateProcess,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"pasteToProcess",nullptr,pasteToProcess,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"captureSelectionSource",nullptr,captureSelectionSource,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"replaceSelectionText",nullptr,replaceSelectionText,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"selectionReplacementStatus",nullptr,selectionReplacementStatus,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"copySelectionToProcess",nullptr,copySelectionToProcess,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startCopyWatch",nullptr,startCopyWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopCopyWatch",nullptr,stopCopyWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"setWindowDragSnapEnabled",nullptr,setWindowDragSnapEnabled,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startBridge",nullptr,startBridge,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopBridge",nullptr,stopBridge,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"postBridge",nullptr,postBridge,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"snapWindow",nullptr,snapWindow,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"focusedWindowFrame",nullptr,focusedWindowFrame,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startFinderTrigger",nullptr,startFinderTrigger,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopFinderTrigger",nullptr,stopFinderTrigger,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"setFinderTriggerOptions",nullptr,setFinderTriggerOptions,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"tileTwoWindows",nullptr,tileTwoWindows,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"frontmostApp",nullptr,frontmostApp,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"notchGeometry",nullptr,notchGeometry,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startIslandAnchorWatch",nullptr,startIslandAnchorWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopIslandAnchorWatch",nullptr,stopIslandAnchorWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startFullscreenWatch",nullptr,startFullscreenWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopFullscreenWatch",nullptr,stopFullscreenWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startOutsideClickWatch",nullptr,startOutsideClickWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopOutsideClickWatch",nullptr,stopOutsideClickWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"setStationaryWindow",nullptr,setStationaryWindow,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startNativeHotKeyWatch",nullptr,startNativeHotKeyWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopNativeHotKeyWatch",nullptr,stopNativeHotKeyWatch,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"registerNativeHotKey",nullptr,registerNativeHotKey,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"unregisterNativeHotKey",nullptr,unregisterNativeHotKey,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"pinchZoomPressed",nullptr,pinchZoomPressed,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"pinchZoomReleased",nullptr,pinchZoomReleased,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"smartZoom",nullptr,smartZoom,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"resetPinchZoom",nullptr,resetPinchZoom,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"startActionBarShield",nullptr,startActionBarShield,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"setActionBarShield",nullptr,setActionBarShield,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"stopActionBarShield",nullptr,stopActionBarShield,nullptr,nullptr,nullptr,napi_default,nullptr}
  };
  napi_define_properties(e,exports,sizeof(d)/sizeof(d[0]),d);
  napi_add_env_cleanup_hook(e, [](void*) {
    stopBridgeMonitoring();
    stopFinderMonitoring();
    stopCopyMonitoring();
    stopDragSnapMonitoring();
    stopIslandBlocker();
    stopFullscreenMonitoring();
    stopOutsideClickMonitoring();
    stopNativeHotKeyMonitoring();
    stopActionBarShieldInternal();
  }, nullptr);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME,init)
