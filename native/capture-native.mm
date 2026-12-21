#import <Cocoa/Cocoa.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreText/CoreText.h>
#import <CoreImage/CoreImage.h>
#include <node_api.h>
#include <condition_variable>
#include <memory>
#include <algorithm>
#include <cstring>
#include <mutex>
#include <unordered_map>
#include <unordered_set>
#include <vector>
#include <string>
#include <cmath>
#include <chrono>

// All AppKit and frame-store mutations run on Electron's AppKit thread. Expensive
// capture/color conversion runs on workers; no JS callback participates in dragging.
static napi_threadsafe_function events=nullptr;
static SCShareableContent *cachedContent=nil;
static NSString *cachedContentFailure=nil;
static std::mutex contentMutex;
static std::condition_variable contentCv;
static bool contentRefreshing=false;
static uint64_t contentEpoch=0;
static std::unordered_set<uint32_t> knownAbsentExcludes;
static std::unordered_set<std::string> registeredFonts;
static std::unordered_map<std::string,std::shared_ptr<struct Frame>> frames;
static double now(){return std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();}
static CGColorSpaceRef srgbColorSpace(){static CGColorSpaceRef space=CGColorSpaceCreateWithName(kCGColorSpaceSRGB);return space;}
static CIContext* sharedCIContext(){static CIContext* ctx=nil;static dispatch_once_t once;dispatch_once(&once,^{ctx=[CIContext contextWithOptions:@{kCIContextCacheIntermediates:@NO}];});return ctx;}
using Bitmap=std::shared_ptr<CGContext>;
static Bitmap rgbaBitmap(size_t width,size_t height){
 return Bitmap(CGBitmapContextCreate(nullptr,width,height,8,width*4,srgbColorSpace(),
               kCGImageAlphaPremultipliedLast|kCGBitmapByteOrder32Big),CGContextRelease);
}
struct Frame{
 CGImageRef image=nullptr;
 CGRect bounds;
 double scale=1,hostTimeMs=0;
 bool decoding=false;
 Bitmap pixels;
 ~Frame(){if(image)CGImageRelease(image);}
};
// Only the main thread publishes/reads the cache. The job retains the source even
// if the picker closes or switches displays before the conversion finishes.
static void preparePixels(std::shared_ptr<Frame> frame){
 if(frame->decoding||frame->pixels)return;
 frame->decoding=true;
 dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
  size_t w=CGImageGetWidth(frame->image),h=CGImageGetHeight(frame->image);
  auto pixels=rgbaBitmap(w,h);
  if(pixels){
   CGContextSetBlendMode(pixels.get(),kCGBlendModeCopy);
   CGContextDrawImage(pixels.get(),CGRectMake(0,0,w,h),frame->image);
  }
  dispatch_async(dispatch_get_main_queue(),^{
   frame->pixels=pixels;
   frame->decoding=false;
  });
 });
}
static NSString* text(napi_env e,napi_value v){size_t n=0;napi_get_value_string_utf8(e,v,nullptr,0,&n);std::string s(n+1,'\0');napi_get_value_string_utf8(e,v,s.data(),s.size(),&n);return [NSString stringWithUTF8String:s.c_str()];}
static napi_value js(napi_env e,NSString*s){napi_value v;napi_create_string_utf8(e,s.UTF8String,NAPI_AUTO_LENGTH,&v);return v;}
static double num(napi_env e,napi_value o,const char*k,double fallback=0){napi_value v;double n;return napi_get_named_property(e,o,k,&v)==napi_ok&&napi_get_value_double(e,v,&n)==napi_ok?n:fallback;}
static bool flag(napi_env e,napi_value o,const char*k){napi_value v;bool b=false;napi_get_named_property(e,o,k,&v);napi_get_value_bool(e,v,&b);return b;}
static NSString* str(napi_env e,napi_value o,const char*k){napi_value v;napi_valuetype t;napi_get_named_property(e,o,k,&v);napi_typeof(e,v,&t);return t==napi_string?text(e,v):@"";}
static NSDictionary* json(napi_env e,napi_value value){napi_value global,J,fn,s;napi_get_global(e,&global);napi_get_named_property(e,global,"JSON",&J);napi_get_named_property(e,J,"stringify",&fn);napi_call_function(e,J,fn,1,&value,&s);NSData*d=[text(e,s) dataUsingEncoding:NSUTF8StringEncoding];return [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];}
static void set(napi_env e,napi_value o,const char*k,double n){napi_value v;napi_create_double(e,n,&v);napi_set_named_property(e,o,k,v);}
static napi_value rectJS(napi_env e,CGRect r){napi_value o;napi_create_object(e,&o);set(e,o,"x",r.origin.x);set(e,o,"y",r.origin.y);set(e,o,"width",r.size.width);set(e,o,"height",r.size.height);return o;}
static CGRect rect(NSDictionary*d){return CGRectMake([d[@"x"] doubleValue],[d[@"y"] doubleValue],[d[@"width"] doubleValue],[d[@"height"] doubleValue]);}
static NSDictionary* dictRect(CGRect r){return @{@"x":@(r.origin.x),@"y":@(r.origin.y),@"width":@(r.size.width),@"height":@(r.size.height)};}
static void emit(NSDictionary*d){if(!events)return;auto*p=new CFTypeRef((__bridge_retained CFTypeRef)d);if(napi_call_threadsafe_function(events,p,napi_tsfn_nonblocking)!=napi_ok){CFRelease(*p);delete p;}}
static void deliver(napi_env e,napi_value fn,void*,void*data){auto*p=(CFTypeRef*)data;NSDictionary*d=CFBridgingRelease(*p);delete p;if(!e)return;NSData*bytes=[NSJSONSerialization dataWithJSONObject:d options:0 error:nil];napi_value global,J,parse,s,out;napi_get_global(e,&global);napi_get_named_property(e,global,"JSON",&J);napi_get_named_property(e,J,"parse",&parse);s=js(e,[[NSString alloc]initWithData:bytes encoding:NSUTF8StringEncoding]);napi_call_function(e,J,parse,1,&s,&out);napi_call_function(e,global,fn,1,&out,nullptr);}
static SCShareableContent* getContent(bool refresh,NSString** outFailure=nullptr,uint64_t* outEpoch=nullptr){
 std::unique_lock<std::mutex> lock(contentMutex);
 if(!refresh&&cachedContent&&cachedContent.displays.count){
  if(outFailure)*outFailure=nil;
  if(outEpoch)*outEpoch=contentEpoch;
  return cachedContent;
 }
 uint64_t startEpoch=contentEpoch;
 bool waited=false;
 while(contentRefreshing){
  waited=true;
  contentCv.wait(lock,[]{return !contentRefreshing;});
  if(cachedContent&&cachedContent.displays.count&&(!refresh||contentEpoch>startEpoch)){
   if(outFailure)*outFailure=nil;
   if(outEpoch)*outEpoch=contentEpoch;
   return cachedContent;
  }
 }
 if(waited&&!refresh){
  if(outFailure)*outFailure=cachedContentFailure;
  if(outEpoch)*outEpoch=contentEpoch;
  return cachedContent;
 }
 contentRefreshing=true;
 lock.unlock();
 dispatch_semaphore_t done=dispatch_semaphore_create(0);
 __block SCShareableContent* result=nil;
 __block NSString* failure=nil;
 [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent*c,NSError*error){
  failure=error.localizedDescription;
  result=c;
  dispatch_semaphore_signal(done);
 }];
 dispatch_semaphore_wait(done,DISPATCH_TIME_FOREVER);
 lock.lock();
 cachedContentFailure=failure;
 if(result){
  cachedContent=result;
  contentEpoch++;
  knownAbsentExcludes.clear();
 }
 uint64_t epoch=contentEpoch;
 SCShareableContent* out=result?:(!refresh?cachedContent:nil);
 contentRefreshing=false;
 lock.unlock();
 contentCv.notify_all();
 if(outFailure)*outFailure=failure;
 if(outEpoch)*outEpoch=epoch;
 return out;
}
static NSColor* color(NSString*s,CGFloat alpha=1){unsigned n=0;[[NSScanner scannerWithString:[s stringByReplacingOccurrencesOfString:@"#" withString:@""]] scanHexInt:&n];return [NSColor colorWithSRGBRed:((n>>16)&255)/255.0 green:((n>>8)&255)/255.0 blue:(n&255)/255.0 alpha:alpha];}
static NSFont* font(NSDictionary*theme,NSString*role,CGFloat size){for(NSString*name in theme[role]){NSFont*f=[NSFont fontWithName:name size:size];if(f)return f;}return [NSFont systemFontOfSize:size];}
static CATextLayer* label(NSString*s,CGRect r,NSColor*c,NSFont*f){CATextLayer*l=[CATextLayer layer];l.frame=r;l.contentsScale=NSScreen.mainScreen.backingScaleFactor;l.string=[[NSAttributedString alloc]initWithString:s attributes:@{NSFontAttributeName:f,NSForegroundColorAttributeName:c}];return l;}
static bool hit(CGRect r,CGPoint p){return CGRectContainsPoint(r,p);}
static bool same(CGRect a,CGRect b){return fabs(a.origin.x-b.origin.x)<3&&fabs(a.origin.y-b.origin.y)<3&&fabs(a.size.width-b.size.width)<5&&fabs(a.size.height-b.size.height)<5;}
static NSString* colorValue(unsigned r,unsigned g,unsigned b,NSString*format){
 if([format isEqual:@"rgb"])return [NSString stringWithFormat:@"rgb(%u, %u, %u)",r,g,b];
 if([format isEqual:@"hsl"]){double R=r/255.0,G=g/255.0,B=b/255.0,hi=MAX(R,MAX(G,B)),lo=MIN(R,MIN(G,B)),d=hi-lo,l=(hi+lo)/2,h=d?(hi==R?(G-B)/d+(G<B?6:0):hi==G?(B-R)/d+2:(R-G)/d+4)*60:0,s=d?d/(1-fabs(2*l-1)):0;return [NSString stringWithFormat:@"hsl(%.0f, %.0f%%, %.0f%%)",round(h),round(s*100),round(l*100)];}
 return [NSString stringWithFormat:@"#%02X%02X%02X",r,g,b];
}

@interface CapturePanel:NSPanel
@end
@implementation CapturePanel
-(BOOL)canBecomeKeyWindow{return YES;}
-(BOOL)canBecomeMainWindow{return NO;}
-(BOOL)performKeyEquivalent:(NSEvent*)e{if((e.modifierFlags&NSEventModifierFlagCommand)&&[e.charactersIgnoringModifiers.lowercaseString isEqual:@"w"]){[self cancelOperation:nil];return YES;}return [super performKeyEquivalent:e];}
-(void)cancelOperation:(id)sender{emit(@{@"type":@"cancel",@"session":[self.contentView valueForKey:@"session"]?:@""});}
@end
// Reuse the two drawing destinations. The small tile is needed only while the
// first decode is pending. Both paths address pixels from the top left.
struct LoupeRaster {
 Bitmap tile,raster;
 std::vector<int> offsets;
 NSInteger step=0;
 CGFloat scale=0;
 int lastX=-1,lastY=-1;

 uint32_t sample(Frame& frame,int px,int py,int side,int magnification,CGFloat density,CALayer*picture){
  int width=(int)CGImageGetWidth(frame.image),height=(int)CGImageGetHeight(frame.image);
  const uint32_t* source;
  if(frame.pixels){
   source=(const uint32_t*)CGBitmapContextGetData(frame.pixels.get());
  }else{
   if(!tile||CGBitmapContextGetWidth(tile.get())!=(size_t)side)tile=rgbaBitmap(side,side);
   int radius=side/2;
   CGContextClearRect(tile.get(),CGRectMake(0,0,side,side));
   CGContextDrawImage(tile.get(),CGRectMake(radius-px,py+radius+1-height,width,height),frame.image);
   source=(const uint32_t*)CGBitmapContextGetData(tile.get());
   width=height=side;
   px=py=radius;
  }
  int size=(int)llround(136*density);
  if(!raster||CGBitmapContextGetWidth(raster.get())!=(size_t)size)raster=rgbaBitmap(size,size);
  if(step!=magnification||scale!=density){
   step=magnification;scale=density;
   offsets.resize(size);
   for(int i=0;i<size;i++)offsets[i]=(int)floor((i+.5-size*.5)/(step*scale)+.5);
  }
  // Trigger Core Graphics copy-on-write before touching the storage behind a
  // previous contents image. Expand each distinct scanline only once.
  CGContextClearRect(raster.get(),CGRectMake(0,0,size,size));
  auto* dest=(uint32_t*)CGBitmapContextGetData(raster.get());
  for(int row=0;row<size;row++,dest+=size){
   if(row&&offsets[row]==offsets[row-1]){memcpy(dest,dest-size,size*4);continue;}
   int y=py+offsets[row];
   if(y<0||y>=height)continue;
   const auto* line=source+y*width;
   for(int col=0;col<size;col++){
    int x=px+offsets[col];
    if(x>=0&&x<width)dest[col]=line[x];
   }
  }
  CGImageRef zoom=CGBitmapContextCreateImage(raster.get());
  picture.contents=(__bridge id)zoom;
  CGImageRelease(zoom);
  return source[py*width+px];
 }
};

@interface CaptureView:NSView {
 LoupeRaster _raster;
 CGRect _paintedSelection;
 NSDictionary *_sizeStyle,*_valueStyle,*_positionStyle;
 NSFont *_uiFont,*_messageFont;
 NSColor *_onInk,*_clay,*_guideBackground,*_buttonBackground;
}
@property(nonatomic,strong) NSString*session;
@property(nonatomic,strong) NSString*mode;
@property(nonatomic,strong) NSDictionary*theme;
@property(nonatomic,strong) NSArray<NSDictionary*>*windows;
@property(nonatomic,strong) NSArray<NSDictionary*>*candidates;
@property(nonatomic,strong) NSArray<NSDictionary*>*options;
@property(nonatomic,strong) NSDictionary*chosen;
@property(nonatomic,strong) NSDictionary*target;
@property(nonatomic,strong) NSString*message;
@property(nonatomic,strong) NSView*guide;
@property(nonatomic,strong) CALayer*backdrop;
@property(nonatomic,strong) CALayer*shade;
@property(nonatomic,strong) CALayer*outline;
@property(nonatomic,strong) CALayer*crosshair;
@property(nonatomic,strong) CALayer*loupe;
@property(nonatomic,strong) CAShapeLayer*loupeGrid;
@property(nonatomic) CGFloat loupeGridStep;
@property(nonatomic) CGFloat loupeGridOffset;
@property(nonatomic,strong) CATextLayer*sizeLabel;
@property(nonatomic,strong) NSButton*retry;
@property(nonatomic) std::shared_ptr<Frame> imageFrame;
@property(nonatomic) CGPoint point;
@property(nonatomic) CGPoint down;
@property(nonatomic) CGPoint choicePoint;
@property(nonatomic) CGPoint lastHover;
@property(nonatomic) CGRect selected;
@property(nonatomic) CGSize fixedSize;
@property(nonatomic) BOOL dragging;
@property(nonatomic) BOOL pressed;
@property(nonatomic) BOOL frozen;
@property(nonatomic) BOOL firstDraw;
@property(nonatomic) BOOL needsVisualUpdate;
@property(nonatomic) double started;
-(void)update;
-(void)flushVisualUpdate;
-(void)applyTheme:(NSDictionary*)theme;
-(void)buildGuide;
-(BOOL)showCrosshair;
-(BOOL)showLoupeGrid;
-(NSInteger)loupeMagnification;
-(NSString*)loupeColorFormat;
@end
static CapturePanel* panel=nil;
static CaptureView* view=nil;
static id localMouseMonitor=nil;
static id globalMouseMonitor=nil;
static uint32_t activeDisplayId=0;
static NSRect activeScreenFrame=NSZeroRect;
static BOOL allowDisplaySwitch=NO;
static void stopDisplayMonitors(){
 if(localMouseMonitor){[NSEvent removeMonitor:localMouseMonitor];localMouseMonitor=nil;}
 if(globalMouseMonitor){[NSEvent removeMonitor:globalMouseMonitor];globalMouseMonitor=nil;}
}
static void checkCursorDisplay(){
 if(!allowDisplaySwitch||!panel||!panel.isVisible||!view||view.frozen||view.pressed||view.dragging||!view.session.length)return;
 NSPoint loc=NSEvent.mouseLocation;
 if(NSPointInRect(loc,activeScreenFrame))return;
 for(NSScreen*s in NSScreen.screens){
  if(NSPointInRect(loc,s.frame)){
   uint32_t did=[s.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
   if(did&&did!=activeDisplayId){
    activeDisplayId=did;activeScreenFrame=s.frame;
    emit(@{@"type":@"display",@"session":view.session,@"displayId":@(did)});
   }
   break;
  }
 }
}
static void startDisplayMonitors(){
 stopDisplayMonitors();
 if(!allowDisplaySwitch)return;
 localMouseMonitor=[NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskMouseMoved handler:^NSEvent*(NSEvent*e){checkCursorDisplay();return e;}];
 globalMouseMonitor=[NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskMouseMoved handler:^(NSEvent*e){(void)e;checkCursorDisplay();}];
}
@implementation CaptureView
-(BOOL)isFlipped{return YES;}
-(BOOL)acceptsFirstResponder{return YES;}
-(BOOL)acceptsFirstMouse:(NSEvent*)e{return YES;}
-(BOOL)showCrosshair{return !self.theme[@"showCrosshair"]||[self.theme[@"showCrosshair"] boolValue];}
-(BOOL)showLoupeGrid{return !self.theme[@"showLoupeGrid"]||[self.theme[@"showLoupeGrid"] boolValue];}
-(NSInteger)loupeMagnification{NSInteger n=[self.theme[@"loupeMagnification"] integerValue];return n==4||n==12?n:8;}
-(NSString*)loupeColorFormat{NSString*s=self.theme[@"loupeColorFormat"];return [s isEqual:@"rgb"]||[s isEqual:@"hsl"]?s:@"hex";}
-(void)updateTrackingAreas{[super updateTrackingAreas];for(NSTrackingArea*a in self.trackingAreas)[self removeTrackingArea:a];[self addTrackingArea:[[NSTrackingArea alloc]initWithRect:self.bounds options:NSTrackingMouseMoved|NSTrackingMouseEnteredAndExited|NSTrackingActiveAlways|NSTrackingInVisibleRect owner:self userInfo:nil]];}
-(void)drawRect:(NSRect)dirty{if(self.imageFrame&&self.session&&!self.firstDraw){self.firstDraw=YES;emit(@{@"type":@"shown",@"session":self.session,@"nativeReadyMs":@(now()-self.started)});}}
-(void)resetCursorRects{[self addCursorRect:self.bounds cursor:[self.mode isEqual:@"window"]||!self.showCrosshair?NSCursor.arrowCursor:NSCursor.crosshairCursor];}
-(void)button:(NSButton*)b{NSString*a=b.identifier;if(self.frozen&&![a isEqual:@"cancel"]&&![a isEqual:@"retry"])return;if([a isEqual:@"cancel"]){emit(@{@"type":@"cancel",@"session":self.session});return;}if([a isEqual:@"retry"]){emit(@{@"type":@"retry",@"session":self.session});return;}if([a isEqual:@"screen"]){self.frozen=YES;self.selected=self.bounds;[self buildGuide];[self update];emit(@{@"type":@"screen",@"session":self.session});return;}self.mode=a;self.chosen=nil;self.dragging=NO;self.pressed=NO;self.selected=CGRectZero;[self buildGuide];[self update];[self.window invalidateCursorRectsForView:self];emit(@{@"type":@"mode",@"session":self.session,@"mode":a});}
-(NSButton*)makeButton:(NSString*)title action:(NSString*)action x:(CGFloat)x width:(CGFloat)w{
 NSButton*b=[[NSButton alloc]initWithFrame:NSMakeRect(x,5,w,28)];b.title=title;b.identifier=action;b.bordered=NO;b.target=self;b.action=@selector(button:);b.font=_uiFont;b.contentTintColor=_onInk;b.wantsLayer=YES;b.layer.cornerRadius=10;b.layer.backgroundColor=([self.mode isEqual:action]?_clay:_buttonBackground).CGColor;
 NSString*icon=self.theme[@"icons"][action];
 if(icon){
  static NSMutableDictionary<NSString*,NSImage*>* iconCache=nil;
  if(!iconCache)iconCache=[NSMutableDictionary dictionary];
  NSImage*img=iconCache[icon];
  if(!img){img=[[NSImage alloc]initWithContentsOfFile:icon];if(img){img.size=NSMakeSize(14,14);[img setTemplate:YES];iconCache[icon]=img;}}
  if(img){b.image=img;b.imagePosition=NSImageLeft;b.imageScaling=NSImageScaleProportionallyDown;}
 }
 [b setAccessibilityLabel:title];[self.guide addSubview:b];return b;
}
-(void)buildGuide{
 [self.guide removeFromSuperview];self.guide=[[NSView alloc]initWithFrame:NSMakeRect(0,0,1,38)];self.guide.wantsLayer=YES;self.guide.layer.backgroundColor=_guideBackground.CGColor;self.guide.layer.cornerRadius=13;
 CGFloat x=5;BOOL manual=[self.mode isEqual:@"rect"];
 if(!self.frozen){if(!manual){NSArray*items=@[@[@"区域",@"area"],@[@"窗口",@"window"],@[@"滚动",@"scroll"]];for(NSArray*a in items){[self makeButton:a[0] action:a[1] x:x width:68];x+=72;}}
 NSString*help=self.frozen?@"":self.fixedSize.width>0?@"移动定位 · 点击放置":manual?@"拖动框选 · R 上次区域": [self.mode isEqual:@"window"]?@"点击窗口 · ⌥ 阴影 · ↩ 确认": [self.mode isEqual:@"scroll"]?@"框选后手动滚动":@"悬停识别 · 滚轮选层 · 拖动框选";
 CATextLayer*l=label(help,CGRectMake(x+8,11,manual?220:260,22),_onInk,_uiFont);[self.guide.layer addSublayer:l];x+=manual?236:276;[self makeButton:@"F 全屏" action:@"screen" x:x width:72];x+=76;
 }else if(self.message.length){CATextLayer*l=label(self.message,CGRectMake(x+8,11,380,22),_onInk,_messageFont);[self.guide.layer addSublayer:l];x+=396;[self makeButton:@"重试" action:@"retry" x:x width:64];x+=68;}
 [self makeButton:@"Esc 取消" action:@"cancel" x:x width:86];x+=91;CGFloat w=MIN(x,self.bounds.size.width-16);self.guide.frame=NSMakeRect((self.bounds.size.width-w)/2,self.bounds.size.height-64,w,38);[self addSubview:self.guide];
}
-(void)setImageFrame:(std::shared_ptr<Frame>)frame{
 _imageFrame=frame;_raster.lastX=-1;
}
-(void)applyTheme:(NSDictionary*)theme{
 if([self.theme isEqual:theme])return;
 self.theme=theme;
 _uiFont=font(theme,@"uiFonts",12.5);
 _messageFont=font(theme,@"uiFonts",12);
 _onInk=color(theme[@"on-ink"]);_clay=color(theme[@"clay"]);
 _buttonBackground=color(theme[@"on-ink"],.08);
 _guideBackground=color(theme[@"ink"],.94);
 NSFont*mono=font(theme,@"monoFonts",11);
 _sizeStyle=@{NSFontAttributeName:font(theme,@"monoFonts",12),NSForegroundColorAttributeName:_onInk};
 _valueStyle=@{NSFontAttributeName:mono,NSForegroundColorAttributeName:_onInk};
 _positionStyle=@{NSFontAttributeName:mono,NSForegroundColorAttributeName:color(theme[@"oat"])};
 NSColor*ink=color(theme[@"ink"]);
 NSColor*shadeColor=color(theme[@"ink"],.52),*lineColor=color(theme[@"on-ink"],.6);
 for(CALayer*part in self.shade.sublayers)part.backgroundColor=shadeColor.CGColor;
 self.outline.borderColor=_clay.CGColor;
 for(CALayer*line in self.crosshair.sublayers)line.backgroundColor=lineColor.CGColor;
 self.sizeLabel.backgroundColor=ink.CGColor;
 self.sizeLabel.string=nil;
 ((CATextLayer*)self.loupe.sublayers[3]).string=nil;
 self.loupe.backgroundColor=ink.CGColor;
 self.loupe.sublayers[1].borderColor=_onInk.CGColor;
 self.loupe.sublayers[1].shadowColor=ink.CGColor;
 self.loupeGrid.strokeColor=color(theme[@"on-ink"],.35).CGColor;
 self.loupeGrid.hidden=!self.showLoupeGrid;
 _raster.lastX=-1;
}
-(void)updateSelection{
 CGRect bounds=self.bounds,r=self.selected;
 BOOL has=!CGRectIsEmpty(r);
 if(!CGRectEqualToRect(_paintedSelection,r)||!CGRectEqualToRect(self.shade.frame,bounds)){
  _paintedSelection=r;
  if(!CGRectEqualToRect(self.shade.frame,bounds))self.shade.frame=bounds;
  // Share the same four edges. Top and bottom run full width, the sides
  // cover only the middle band, including when the selection touches an edge.
  CGRect hole=CGRectIntersection(bounds,r);
  BOOL full=CGRectIsEmpty(hole);
  NSArray<CALayer*>*parts=self.shade.sublayers;
  CGFloat w=bounds.size.width,h=bounds.size.height;
  parts[0].frame=full?bounds:CGRectMake(0,0,w,CGRectGetMinY(hole));
  for(int i=1;i<4;i++)parts[i].hidden=full;
  if(!full){
   CGFloat x=CGRectGetMaxX(hole),y=CGRectGetMaxY(hole);
   parts[1].frame=CGRectMake(0,y,w,h-y);
   parts[2].frame=CGRectMake(0,hole.origin.y,hole.origin.x,hole.size.height);
   parts[3].frame=CGRectMake(x,hole.origin.y,w-x,hole.size.height);
  }
  self.outline.hidden=!has;
  if(has)self.outline.frame=CGRectInset(r,-.75,-.75);
  self.sizeLabel.hidden=!has;
  if(has){
   CGFloat y=r.origin.y>=33?r.origin.y-30:r.origin.y+6;
   self.sizeLabel.frame=CGRectMake(MAX(8,MIN(w-180,r.origin.x)),y,180,26);
  }
 }
 if(!has)return;
 NSString*s=[NSString stringWithFormat:@"%.0f × %.0f%@",r.size.width*CGImageGetWidth(_imageFrame->image)/bounds.size.width,
             r.size.height*CGImageGetHeight(_imageFrame->image)/bounds.size.height,
             !self.frozen&&[self.mode isEqual:@"window"]?@"  窗口":@""];
 if(![[(NSAttributedString*)self.sizeLabel.string string] isEqual:s])
  self.sizeLabel.string=[[NSAttributedString alloc]initWithString:s attributes:_sizeStyle];
}
-(void)updateGrid:(NSInteger)step side:(NSInteger)side scale:(CGFloat)scale{
 if(self.loupeGridStep==step&&self.loupeGrid.contentsScale==scale)return;
 self.loupeGrid.frame=self.loupe.sublayers[0].bounds;
 self.loupeGrid.contentsScale=scale;self.loupeGrid.lineWidth=1/scale;
 self.loupeGridStep=step;
 self.loupeGridOffset=fmod((136-side*step)/2.0,step);
 if(self.loupeGridOffset<0)self.loupeGridOffset+=step;
 CGMutablePathRef grid=CGPathCreateMutable();
 for(CGFloat edge=self.loupeGridOffset;edge<136;edge+=step){
  CGFloat p=edge+.5/scale;
  CGPathMoveToPoint(grid,nullptr,p,0);CGPathAddLineToPoint(grid,nullptr,p,136);
  CGPathMoveToPoint(grid,nullptr,0,p);CGPathAddLineToPoint(grid,nullptr,136,p);
 }
 self.loupeGrid.path=grid;CGPathRelease(grid);
}
-(void)updateLoupe{
 CGFloat W=self.bounds.size.width,H=self.bounds.size.height;
 int w=(int)CGImageGetWidth(_imageFrame->image),h=(int)CGImageGetHeight(_imageFrame->image);
 int px=std::clamp((int)floor(self.point.x*w/W),0,w-1),py=std::clamp((int)floor(self.point.y*h/H),0,h-1);
 NSInteger step=self.loupeMagnification;
 CGFloat scale=MAX(2,self.window.backingScaleFactor);
 CGFloat width=self.loupe.bounds.size.width;
 if(px!=_raster.lastX||py!=_raster.lastY||step!=_raster.step||scale!=_raster.scale){
  _raster.lastX=px;_raster.lastY=py;
  NSInteger side=(NSInteger)ceil(136.0/step);
  if(side%2==0)side++;
  NSArray<CALayer*>*layers=self.loupe.sublayers;
  CALayer*picture=layers[0],*center=layers[1],*chip=layers[2];
  uint32_t pixel=_raster.sample(*_imageFrame,px,py,side,step,scale,picture);
  const auto*rgba=(const unsigned char*)&pixel;
  unsigned a=rgba[3],r=a?MIN(255,rgba[0]*255/a):0,g=a?MIN(255,rgba[1]*255/a):0,b=a?MIN(255,rgba[2]*255/a):0;

  CATextLayer*value=(CATextLayer*)layers[3],*position=(CATextLayer*)layers[4];
  NSString*formatted=colorValue(r,g,b,self.loupeColorFormat);
  NSAttributedString*valueText=value.string;
  if(![valueText.string isEqual:formatted]){
   valueText=[[NSAttributedString alloc]initWithString:formatted attributes:_valueStyle];
   value.string=valueText;
  }
  chip.backgroundColor=[NSColor colorWithSRGBRed:r/255.0 green:g/255.0 blue:b/255.0 alpha:1].CGColor;
  NSAttributedString*positionText=[[NSAttributedString alloc]initWithString:[NSString stringWithFormat:@"X %d · Y %d px",px,py] attributes:_positionStyle];
  position.string=positionText;
  width=MAX(160,MAX(ceil(valueText.size.width)+44,ceil(positionText.size.width)+24));
  BOOL resized=width!=self.loupe.bounds.size.width;
  if(resized){
   picture.frame=CGRectMake((width-136)/2,12,136,136);
   value.frame=CGRectMake(32,151,width-44,20);
   position.frame=CGRectMake(12,173,width-24,20);
  }
  picture.contentsScale=scale;
  [self updateGrid:step side:side scale:scale];
  center.hidden=!self.showCrosshair;
  BOOL stepChanged=center.bounds.size.width!=step;
  if(resized||stepChanged)center.frame=CGRectMake((width-step)/2,80-step/2.0,step,step);
  // Cover the solid shadow's interior with the exact sampled pixel.
  center.backgroundColor=chip.backgroundColor;
  if(stepChanged){
   CGPathRef path=CGPathCreateWithRect(center.bounds,nullptr);
   center.shadowPath=path;CGPathRelease(path);
  }
 }
 CGFloat left=self.point.x+24+width<=W-8?self.point.x+24:self.point.x-width-24;
 CGFloat top=self.point.y+224<=H-8?self.point.y+24:self.point.y-224;
 self.loupe.frame=CGRectMake(MAX(8,MIN(W-width-8,left)),MAX(8,MIN(H-208,top)),width,200);
}
-(void)layout{
 [super layout];
 [self flushVisualUpdate];
}
-(void)flushVisualUpdate{if(self.needsVisualUpdate)[self update];}
-(void)scheduleVisualUpdate{
 if(self.needsVisualUpdate)return;
 self.needsVisualUpdate=YES;
 [self setNeedsLayout:YES];
}
-(void)update{
 self.needsVisualUpdate=NO;
 if(!self.imageFrame)return;[CATransaction begin];[CATransaction setDisableActions:YES];CGFloat W=self.bounds.size.width,H=self.bounds.size.height;
 if(!self.frozen&&self.fixedSize.width>0){self.selected=CGRectMake(MAX(0,MIN(W-self.fixedSize.width,self.point.x-self.fixedSize.width/2)),MAX(0,MIN(H-self.fixedSize.height,self.point.y-self.fixedSize.height/2)),self.fixedSize.width,self.fixedSize.height);}
 else if(!self.frozen&&!self.dragging){self.target=nil;for(NSDictionary*w in self.windows)if(hit(rect(w),self.point)){self.target=w;break;}
 if([self.mode isEqual:@"window"])self.selected=self.target?rect(self.target):CGRectZero;
 else if([self.mode isEqual:@"rect"])self.selected=CGRectZero;
 else {NSMutableArray*list=[NSMutableArray array];for(NSDictionary*c in self.candidates)if(hit(rect(c),self.point))[list addObject:c];self.options=list;if(self.chosen&&hit(rect(self.chosen),self.point))self.selected=rect(self.chosen);else{self.chosen=nil;self.selected=list.count?rect(list[0]):CGRectZero;}}}
 [self updateSelection];
 BOOL hideLoupe=self.frozen||hit(self.guide.frame,self.point);
 self.crosshair.hidden=hideLoupe||!self.showCrosshair;
 if(!self.crosshair.hidden){
  self.crosshair.sublayers[0].frame=CGRectMake(0,self.point.y-.5,W,1);
  self.crosshair.sublayers[1].frame=CGRectMake(self.point.x-.5,0,1,H);
 }
 self.loupe.hidden=hideLoupe;
 if(!hideLoupe)[self updateLoupe];
 [CATransaction commit];
}
-(void)mouseMoved:(NSEvent*)e{if(self.frozen)return;self.point=[self convertPoint:e.locationInWindow fromView:nil];if(self.chosen&&(hypot(self.point.x-self.choicePoint.x,self.point.y-self.choicePoint.y)>=5||!hit(rect(self.chosen),self.point)))self.chosen=nil;[self scheduleVisualUpdate];if(![self.mode isEqual:@"rect"]&&![self.mode isEqual:@"window"]&&hypot(self.point.x-self.lastHover.x,self.point.y-self.lastHover.y)>=5){self.lastHover=self.point;emit(@{@"type":@"hover",@"session":self.session,@"x":@(self.point.x),@"y":@(self.point.y)});}}
-(void)mouseDown:(NSEvent*)e{if(!self.imageFrame)return;if(self.frozen){if(e.clickCount==2&&![self.mode isEqual:@"scroll"]&&hit(self.selected,[self convertPoint:e.locationInWindow fromView:nil]))emit(@{@"type":@"copy",@"session":self.session});return;}[self mouseMoved:e];[self flushVisualUpdate];if([self.mode isEqual:@"window"]){if(self.target){self.frozen=YES;[self buildGuide];[self update];emit(@{@"type":@"window",@"session":self.session,@"id":self.target[@"id"],@"shadow":@((e.modifierFlags&NSEventModifierFlagOption)!=0)});}return;}self.down=self.point;self.pressed=YES;}
-(void)updateDrag:(BOOL)square{
 if(!self.dragging)return;
 CGFloat dx=self.point.x-self.down.x,dy=self.point.y-self.down.y;
 if(square){CGFloat d=MIN(MAX(fabs(dx),fabs(dy)),MIN(dx<0?self.down.x:self.bounds.size.width-self.down.x,dy<0?self.down.y:self.bounds.size.height-self.down.y));dx=dx<0?-d:d;dy=dy<0?-d:d;}
 self.selected=CGRectMake(MIN(self.down.x+dx,self.down.x),MIN(self.down.y+dy,self.down.y),fabs(dx),fabs(dy));[self scheduleVisualUpdate];
}
-(void)mouseDragged:(NSEvent*)e{
 if(self.frozen||!self.pressed||self.fixedSize.width>0)return;
 self.point=[self convertPoint:e.locationInWindow fromView:nil];self.point=CGPointMake(MAX(0,MIN(self.bounds.size.width,self.point.x)),MAX(0,MIN(self.bounds.size.height,self.point.y)));
 if(hypot(self.point.x-self.down.x,self.point.y-self.down.y)>3)self.dragging=YES;
 [self updateDrag:(e.modifierFlags&NSEventModifierFlagShift)!=0];
}
-(void)flagsChanged:(NSEvent*)e{if(!self.frozen&&self.pressed&&self.fixedSize.width==0)[self updateDrag:(e.modifierFlags&NSEventModifierFlagShift)!=0];[self flushVisualUpdate];}
-(void)mouseUp:(NSEvent*)e{[self flushVisualUpdate];if(self.frozen||!self.pressed||!self.imageFrame)return;self.pressed=NO;CGRect r=self.selected;if(r.size.width*CGImageGetWidth(self.imageFrame->image)/self.bounds.size.width<2||r.size.height*CGImageGetHeight(self.imageFrame->image)/self.bounds.size.height<2)return;self.frozen=YES;self.dragging=NO;
 // Leave the completed selection on screen until the editor has a composited frame.
 if([self.mode isEqual:@"scroll"]){[self buildGuide];[self update];}
 emit(@{@"type":[self.mode isEqual:@"scroll"]?@"scroll":@"select",@"session":self.session,@"rect":dictRect(r),@"kind":[self.mode isEqual:@"rect"]?@"rect":@"area"});}
-(void)rightMouseDown:(NSEvent*)e{if(self.pressed){self.pressed=NO;self.dragging=NO;self.selected=CGRectZero;[self update];}else emit(@{@"type":@"cancel",@"session":self.session});}
-(void)scrollWheel:(NSEvent*)e{[self flushVisualUpdate];if(self.frozen||[self.mode isEqual:@"window"]||[self.mode isEqual:@"rect"]||!self.options.count)return;NSInteger index=0;for(NSUInteger i=0;i<self.options.count;i++)if(same(rect(self.options[i]),self.selected)){index=i;break;}index=(index+(e.scrollingDeltaY<0?1:-1)+(NSInteger)self.options.count)%self.options.count;self.chosen=self.options[index];self.choicePoint=self.point;[self update];}
-(BOOL)performKeyEquivalent:(NSEvent*)e{
 if(!self.imageFrame)return NO;
 NSEventModifierFlags mods=e.modifierFlags&NSEventModifierFlagDeviceIndependentFlagsMask;
 if(mods==NSEventModifierFlagCommand&&[e.charactersIgnoringModifiers.lowercaseString isEqual:@"c"]){
  [self flushVisualUpdate];
  if([self.mode isEqual:@"scroll"])return NO;
  if(self.frozen){
   if(self.selected.size.width>0){emit(@{@"type":@"copy",@"session":self.session});return YES;}
   return NO;
  }
  if([self.mode isEqual:@"window"]){
   if(!self.target)return NO;
   self.frozen=YES;[self buildGuide];[self update];
   emit(@{@"type":@"window",@"session":self.session,@"id":self.target[@"id"],@"shadow":@NO});
   emit(@{@"type":@"copy",@"session":self.session});
   return YES;
  }
  if(self.selected.size.width>0){
   self.pressed=YES;[self mouseUp:e];
   if(self.frozen){emit(@{@"type":@"copy",@"session":self.session});return YES;}
  }
 }
 return [super performKeyEquivalent:e];
}
-(void)keyDown:(NSEvent*)e{[self flushVisualUpdate];if(!self.imageFrame)return;NSString*k=e.charactersIgnoringModifiers.lowercaseString;if(e.keyCode==53&&self.pressed){self.pressed=NO;self.dragging=NO;self.selected=CGRectZero;[self update];return;}if(e.keyCode==53||((e.modifierFlags&NSEventModifierFlagCommand)&&[k isEqual:@"w"])) {[self button:({NSButton*b=[NSButton new];b.identifier=@"cancel";b;})];return;}if(self.frozen)return;if([k isEqual:@"r"]&&!(e.modifierFlags&(NSEventModifierFlagCommand|NSEventModifierFlagControl|NSEventModifierFlagOption|NSEventModifierFlagShift))){emit(@{@"type":@"last",@"session":self.session});return;}if(e.keyCode==36&&![self.mode isEqual:@"window"]&&self.selected.size.width>0){self.pressed=YES;[self mouseUp:e];emit(@{@"type":@"copy",@"session":self.session});return;}if([k isEqual:@"f"]&&!(e.modifierFlags&(NSEventModifierFlagCommand|NSEventModifierFlagControl))){NSButton*b=[NSButton new];b.identifier=@"screen";[self button:b];}else if([k isEqual:@" "]&&![self.mode isEqual:@"rect"]){NSButton*b=[NSButton new];b.identifier=[self.mode isEqual:@"area"]?@"window":@"area";[self button:b];}else if(e.keyCode==36&&[self.mode isEqual:@"window"]&&self.target){self.frozen=YES;[self buildGuide];[self update];emit(@{@"type":@"window",@"session":self.session,@"id":self.target[@"id"],@"shadow":@((e.modifierFlags&NSEventModifierFlagOption)!=0)});}}
@end

static void ensurePanel(){if(panel)return;panel=[[CapturePanel alloc]initWithContentRect:NSMakeRect(0,0,760,500) styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];panel.releasedWhenClosed=NO;panel.excludedFromWindowsMenu=YES;panel.level=CGWindowLevelForKey(kCGScreenSaverWindowLevelKey);panel.collectionBehavior=NSWindowCollectionBehaviorCanJoinAllSpaces|NSWindowCollectionBehaviorFullScreenAuxiliary|NSWindowCollectionBehaviorStationary|NSWindowCollectionBehaviorIgnoresCycle;panel.hidesOnDeactivate=NO;panel.opaque=YES;panel.hasShadow=NO;panel.acceptsMouseMovedEvents=YES;panel.animationBehavior=NSWindowAnimationBehaviorNone;panel.title=@"Lasso 截图选择";view=[[CaptureView alloc]initWithFrame:panel.contentView.bounds];view.wantsLayer=YES;view.layer.geometryFlipped=YES;panel.contentView=view;
 view.backdrop=[CALayer layer];view.backdrop.contentsGravity=kCAGravityResize;[view.layer addSublayer:view.backdrop];
 view.shade=[CALayer layer];[view.layer addSublayer:view.shade];
 for(int i=0;i<4;i++)[view.shade addSublayer:[CALayer layer]];
 view.outline=[CALayer layer];view.outline.backgroundColor=NSColor.clearColor.CGColor;
 view.outline.borderWidth=1.5;[view.layer addSublayer:view.outline];
 view.crosshair=[CALayer layer];[view.layer addSublayer:view.crosshair];
 for(int i=0;i<2;i++)[view.crosshair addSublayer:[CALayer layer]];
 view.loupe=[CALayer layer];view.loupe.cornerRadius=10;view.loupe.masksToBounds=YES;[view.layer addSublayer:view.loupe];
 CALayer*picture=[CALayer layer];picture.frame=CGRectMake(12,12,136,136);
 picture.magnificationFilter=kCAFilterNearest;picture.minificationFilter=kCAFilterNearest;
 picture.masksToBounds=YES;[view.loupe addSublayer:picture];
 view.loupeGrid=[CAShapeLayer layer];view.loupeGrid.fillColor=NSColor.clearColor.CGColor;
 [picture addSublayer:view.loupeGrid];
 CALayer*center=[CALayer layer];center.borderWidth=1;
 center.shadowOpacity=1;center.shadowRadius=0;center.shadowOffset=CGSizeMake(1,1);
 [view.loupe addSublayer:center];
 CALayer*swatch=[CALayer layer];swatch.frame=CGRectMake(12,154,12,12);swatch.cornerRadius=3;
 [view.loupe addSublayer:swatch];
 [view.loupe addSublayer:[CATextLayer layer]];
 [view.loupe addSublayer:[CATextLayer layer]];
 view.sizeLabel=[CATextLayer layer];view.sizeLabel.cornerRadius=6;[view.layer addSublayer:view.sizeLabel];
}
// Window ordering animation and Core Animation layer actions are independent.
// Reused panels must publish the new screen geometry and image in one nonanimated transaction.
static void withoutCaptureAnimation(void (^updates)(void)) {
 [NSAnimationContext beginGrouping];
 NSAnimationContext.currentContext.duration=0;
 NSAnimationContext.currentContext.allowsImplicitAnimation=NO;
 [CATransaction begin];
 [CATransaction setDisableActions:YES];
 updates();
 [CATransaction commit];
 [NSAnimationContext endGrouping];
}
static napi_value warmup(napi_env e,napi_callback_info info){
 size_t n=2;napi_value args[2];napi_get_cb_info(e,info,&n,args,nullptr,nullptr);
 NSDictionary*theme=json(e,args[0]);
 for(NSString*file in theme[@"fontFiles"]){
  std::string path=file.UTF8String?:"";
  if(!path.empty()&&registeredFonts.insert(path).second){
   CTFontManagerRegisterFontsForURL((__bridge CFURLRef)[NSURL fileURLWithPath:file],kCTFontManagerScopeProcess,nullptr);
  }
 }
 ensurePanel();
 withoutCaptureAnimation(^{
  [view applyTheme:theme];
  if(!view.imageFrame){
   NSRect target=NSScreen.screens.firstObject.frame;
   [panel setFrame:target display:NO];
   [view setFrameSize:target.size];
   view.mode=@"rect";
  }
  [view buildGuide];[view update];[panel invalidateCursorRectsForView:view];
 });
 if(n>1&&!events){
  napi_value name=js(e,@"capture-events");
  napi_create_threadsafe_function(e,args[1],nullptr,name,0,1,nullptr,nullptr,nullptr,deliver,&events);
  napi_unref_threadsafe_function(e,events);
 }
 if(CGPreflightScreenCaptureAccess()){
  bool shouldWarm=false;
  {
   std::lock_guard<std::mutex> lock(contentMutex);
   shouldWarm=(!cachedContent||!cachedContent.displays.count)&&!contentRefreshing;
  }
  if(shouldWarm)dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{getContent(false);});
 }
 return nullptr;
}
struct CaptureJob{napi_async_work work;napi_deferred promise;uint32_t display=0,window=0;CGRect bounds=CGRectZero;bool shadow=false,includeCursor=false,needHostTime=false;std::vector<uint32_t> exclude;std::shared_ptr<Frame> frame;std::string error;double elapsed=0,queuedAt=0,queueMs=0,workMs=0;};
static void captureRun(napi_env,void*data){@autoreleasepool{
 auto*j=(CaptureJob*)data;double start=now();j->queueMs=start-j->queuedAt;
 NSString*fetchFailure=nil;uint64_t epoch=0;
 SCShareableContent*c=getContent(j->window!=0,&fetchFailure,&epoch);
 if(!c||!c.displays.count){j->error=(fetchFailure?:@"屏幕暂时无法截图，请先解锁桌面后重试").UTF8String;return;}
 SCDisplay*d=nil;SCWindow*w=nil;NSMutableArray*excluded=[NSMutableArray array];
 for(int pass=0;pass<2;pass++){
  d=nil;w=nil;[excluded removeAllObjects];
  for(SCDisplay*x in c.displays)if(x.displayID==j->display){d=x;break;}
  if(j->window){
   for(SCWindow*x in c.windows)if(x.windowID==j->window){w=x;break;}
   if(w)break;
  }else if(d){
   std::unordered_set<uint32_t> foundExcludes;
   if(!j->exclude.empty()){
    for(SCWindow*x in c.windows){
     for(uint32_t id:j->exclude){
      if(x.windowID==id){[excluded addObject:x];foundExcludes.insert(id);break;}
     }
    }
   }
   bool missingExclude=false;
   if(foundExcludes.size()<j->exclude.size()){
    std::lock_guard<std::mutex> lock(contentMutex);
    if(pass==0){
     for(uint32_t id:j->exclude){
      if(!foundExcludes.count(id)&&(epoch!=contentEpoch||!knownAbsentExcludes.count(id))){missingExclude=true;break;}
     }
    }else if(epoch==contentEpoch){
     for(uint32_t id:j->exclude)if(!foundExcludes.count(id))knownAbsentExcludes.insert(id);
    }
   }
   if(!missingExclude)break;
  }
  if(pass==0){
   c=getContent(true,&fetchFailure,&epoch);
   if(!c||!c.displays.count){j->error=(fetchFailure?:@"屏幕暂时无法截图，请先解锁桌面后重试").UTF8String;return;}
  }
 }
 if((j->window&&!w)||(!j->window&&!d)){j->error=j->window?"窗口已关闭，请重新选择":"屏幕已断开，请重新截图";return;}
 SCContentFilter*filter;
 if(w)filter=[[SCContentFilter alloc]initWithDesktopIndependentWindow:w];
 else{filter=[[SCContentFilter alloc]initWithDisplay:d excludingWindows:excluded];filter.includeMenuBar=YES;}
 SCStreamConfiguration*config=[SCStreamConfiguration new];
 config.showsCursor=j->includeCursor;
 config.shouldBeOpaque=(w==nil);
 config.captureResolution=SCCaptureResolutionBest;
 config.colorSpaceName=kCGColorSpaceSRGB;
 config.ignoreShadowsSingleWindow=!j->shadow;
 config.includeChildWindows=YES;
 config.ignoreGlobalClipSingleWindow=YES;
 config.scalesToFit=NO;
 CGFloat scale=filter.pointPixelScale;CGRect source=w?w.frame:j->bounds;CGFloat margin=w&&j->shadow?32:0;
 if(w){j->bounds=CGRectInset(source,-margin,-margin);}
 else{config.sourceRect=CGRectMake(j->bounds.origin.x-d.frame.origin.x,j->bounds.origin.y-d.frame.origin.y,j->bounds.size.width,j->bounds.size.height);}
 config.width=llround(j->bounds.size.width*scale);config.height=llround(j->bounds.size.height*scale);
 dispatch_semaphore_t done=dispatch_semaphore_create(0);__block CGImageRef image=nullptr;__block NSString*error=nil;__block double hostTimeMs=0;
 if(j->needHostTime){
  [SCScreenshotManager captureSampleBufferWithFilter:filter configuration:config completionHandler:^(CMSampleBufferRef sample,NSError*failure){
   if(sample){
    CVImageBufferRef pixel=CMSampleBufferGetImageBuffer(sample);
    if(pixel){
     CIImage*ci=[CIImage imageWithCVPixelBuffer:pixel];
     image=[sharedCIContext() createCGImage:ci fromRect:ci.extent];
     hostTimeMs=CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample))*1000;
    }
   }
   error=failure.localizedDescription;
   dispatch_semaphore_signal(done);
  }];
 }else{
  [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef result,NSError*failure){
   if(result){
    image=CGImageRetain(result);
    hostTimeMs=CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock()))*1000;
   }
   error=failure.localizedDescription;
   dispatch_semaphore_signal(done);
  }];
 }
 dispatch_semaphore_wait(done,DISPATCH_TIME_FOREVER);
 if(!image){j->error=(error?:@"屏幕捕获失败，请确认桌面已解锁").UTF8String;return;}
 j->frame=std::make_shared<Frame>();j->frame->image=image;j->frame->hostTimeMs=hostTimeMs;j->frame->bounds=j->bounds;j->frame->scale=scale;j->elapsed=now()-start;
}((CaptureJob*)data)->workMs=now()-((CaptureJob*)data)->queuedAt;}
static void captureDone(napi_env e,napi_status status,void*data){auto*j=(CaptureJob*)data;if(status!=napi_ok||!j->error.empty()){napi_value message=js(e,[NSString stringWithUTF8String:j->error.c_str()]),error;napi_create_error(e,nullptr,message,&error);napi_reject_deferred(e,j->promise,error);}else{NSString*id=NSUUID.UUID.UUIDString;frames[id.UTF8String]=j->frame;napi_value result;napi_create_object(e,&result);napi_set_named_property(e,result,"id",js(e,id));set(e,result,"width",CGImageGetWidth(j->frame->image));set(e,result,"height",CGImageGetHeight(j->frame->image));set(e,result,"scale",j->frame->scale);set(e,result,"captureMs",j->elapsed);set(e,result,"hostTimeMs",j->frame->hostTimeMs);set(e,result,"queueMs",j->queueMs);set(e,result,"completionMs",now()-j->queuedAt);set(e,result,"workMs",j->workMs);napi_set_named_property(e,result,"bounds",rectJS(e,j->frame->bounds));napi_resolve_deferred(e,j->promise,result);}napi_delete_async_work(e,j->work);delete j;}
static napi_value capture(napi_env e,napi_callback_info info){
 size_t n=1;napi_value args[1];napi_get_cb_info(e,info,&n,args,nullptr,nullptr);
 auto*j=new CaptureJob();j->queuedAt=now();
 NSDictionary*d=json(e,args[0]);
 j->display=[d[@"displayId"] unsignedIntValue];
 j->window=[d[@"windowId"] unsignedIntValue];
 j->bounds=rect(d[@"bounds"]);
 j->shadow=[d[@"shadow"] boolValue];
 j->includeCursor=[d[@"includeCursor"] boolValue];
 j->needHostTime=[d[@"needHostTime"] boolValue];
 bool hasScreenRect=(!j->window&&NSScreen.screens.count>0);
 NSRect targetRect=NSZeroRect;
 if(hasScreenRect){
  CGFloat desktopTop=NSScreen.screens[0].frame.size.height;
  targetRect=NSMakeRect(j->bounds.origin.x,desktopTop-j->bounds.origin.y-j->bounds.size.height,j->bounds.size.width,j->bounds.size.height);
 }
 auto maybeExclude=[&](uint32_t wid){
  if(!wid)return;
  if(hasScreenRect){
   NSWindow*nw=[NSApp windowWithWindowNumber:(NSInteger)wid];
   if(nw&&(!nw.isVisible||!nw.isOnActiveSpace||!NSIntersectsRect(nw.frame,targetRect)))return;
  }
  j->exclude.push_back(wid);
 };
 for(NSNumber*x in d[@"exclude"])maybeExclude(x.unsignedIntValue);
 if(panel&&panel.isVisible)maybeExclude((uint32_t)panel.windowNumber);
 napi_value p,name=js(e,@"capture-native");
 napi_create_promise(e,&j->promise,&p);
 napi_create_async_work(e,nullptr,name,captureRun,captureDone,j,&j->work);
 napi_queue_async_work(e,j->work);
 return p;
}
// The JS buffer is a private bitmap copy. Keep it alive until the encoder completes.
struct PngJob {
 napi_async_work work;
 napi_deferred promise;
 napi_ref bitmap;
 void *bytes;
 size_t length;
 uint32_t width, height;
 NSData *result;
};
static void encodePngRun(napi_env, void *data) {
 @autoreleasepool {
  auto *job=static_cast<PngJob*>(data);
  CGDataProviderRef provider=CGDataProviderCreateWithData(nullptr,job->bytes,job->length,nullptr);
  CGImageRef image=CGImageCreate(job->width,job->height,8,32,size_t(job->width)*4,srgbColorSpace(),
    kCGBitmapByteOrder32Little|kCGImageAlphaPremultipliedFirst,provider,nullptr,false,kCGRenderingIntentDefault);
  if(image){
   NSBitmapImageRep *rep=[[NSBitmapImageRep alloc] initWithCGImage:image];
   job->result=[rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
   CGImageRelease(image);
  }
  CGDataProviderRelease(provider);
 }
}
static void encodePngDone(napi_env env,napi_status status,void *data) {
 auto *job=static_cast<PngJob*>(data);
 napi_value value;
 if(status==napi_ok && job->result.length && napi_create_buffer_copy(env,job->result.length,job->result.bytes,nullptr,&value)==napi_ok){
  napi_resolve_deferred(env,job->promise,value);
 }else{
  napi_create_error(env,nullptr,js(env,@"截图历史图片编码失败"),&value);
  napi_reject_deferred(env,job->promise,value);
 }
 napi_delete_reference(env,job->bitmap);
 napi_delete_async_work(env,job->work);
 delete job;
}
static napi_value encodePng(napi_env env,napi_callback_info info) {
 size_t n=3,length=0;
 napi_value args[3],promise;
 void *bytes=nullptr;
 uint32_t width=0,height=0;
 napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
 if(n!=3 || napi_get_buffer_info(env,args[0],&bytes,&length)!=napi_ok ||
    napi_get_value_uint32(env,args[1],&width)!=napi_ok || napi_get_value_uint32(env,args[2],&height)!=napi_ok ||
    !width || !height || uint64_t(width)*height>40000000 || length!=size_t(width)*height*4){
  napi_throw_error(env,nullptr,"截图历史像素无效");return nullptr;
 }
 auto *job=new PngJob{};
 job->bytes=bytes;job->length=length;job->width=width;job->height=height;
 napi_create_reference(env,args[0],1,&job->bitmap);
 napi_create_promise(env,&job->promise,&promise);
 napi_status status=napi_create_async_work(env,nullptr,js(env,@"capture-history-png"),encodePngRun,encodePngDone,job,&job->work);
 if(status==napi_ok)status=napi_queue_async_work(env,job->work);
 if(status!=napi_ok){
  if(job->work)napi_delete_async_work(env,job->work);
  napi_delete_reference(env,job->bitmap);
  delete job;
  napi_throw_error(env,nullptr,"截图历史编码未启动");return nullptr;
 }
 return promise;
}
struct PixelJob{napi_async_work work;napi_deferred promise;std::shared_ptr<Frame> frame;CGRect crop;size_t width=0,height=0,maxWidth=0;bool rgba=false;std::vector<unsigned char> bytes;};
static void pixelsRun(napi_env,void*data){@autoreleasepool{
 auto*j=(PixelJob*)data;
 CGImageRef image=CGImageCreateWithImageInRect(j->frame->image,j->crop);
 j->width=CGImageGetWidth(image);j->height=CGImageGetHeight(image);
 if(j->maxWidth&&j->width>j->maxWidth){j->height=MAX(1,llround(j->height*(double)j->maxWidth/j->width));j->width=j->maxWidth;}
 j->bytes.resize(j->width*j->height*4);
 CGColorSpaceRef space=srgbColorSpace();
 CGBitmapInfo info=j->rgba?(kCGBitmapByteOrder32Big|kCGImageAlphaPremultipliedLast):(kCGBitmapByteOrder32Little|kCGImageAlphaPremultipliedFirst);
 CGContextRef ctx=CGBitmapContextCreate(j->bytes.data(),j->width,j->height,8,j->width*4,space,info);
 CGContextDrawImage(ctx,CGRectMake(0,0,j->width,j->height),image);
 CGImageAlphaInfo alphaInfo=CGImageGetAlphaInfo(image);
 CGContextRelease(ctx);CGImageRelease(image);
 bool mayHaveTransparency=alphaInfo!=kCGImageAlphaNone&&alphaInfo!=kCGImageAlphaNoneSkipFirst&&alphaInfo!=kCGImageAlphaNoneSkipLast;
 if(j->rgba&&mayHaveTransparency){
  unsigned char*p=j->bytes.data();
  const size_t n=j->bytes.size();
  for(size_t i=0;i<n;i+=4){
   unsigned a=p[i+3];
   if(a==255)continue;
   if(a==0){p[i]=p[i+1]=p[i+2]=0;continue;}
   p[i]=MIN(255u,p[i]*255u/a);
   p[i+1]=MIN(255u,p[i+1]*255u/a);
   p[i+2]=MIN(255u,p[i+2]*255u/a);
  }
 }
}}
static void pixelsDone(napi_env e,napi_status status,void*data){auto*j=(PixelJob*)data;napi_value out;napi_create_object(e,&out);set(e,out,"width",j->width);set(e,out,"height",j->height);napi_value buffer;napi_create_buffer_copy(e,j->bytes.size(),j->bytes.data(),nullptr,&buffer);napi_set_named_property(e,out,"data",buffer);napi_resolve_deferred(e,j->promise,out);napi_delete_async_work(e,j->work);delete j;}
static napi_value pixels(napi_env e,napi_callback_info info){size_t n=3;napi_value a[3];napi_get_cb_info(e,info,&n,a,nullptr,nullptr);auto f=frames.find(text(e,a[0]).UTF8String);if(f==frames.end()){napi_throw_error(e,nullptr,"截图会话已结束");return nullptr;}auto*j=new PixelJob();j->frame=f->second;NSDictionary*options=json(e,a[1]);j->rgba=[options[@"format"] isEqual:@"rgba"];j->maxWidth=[options[@"maxWidth"] unsignedLongValue];j->crop=options[@"rect"]?rect(options[@"rect"]):CGRectMake(0,0,CGImageGetWidth(j->frame->image),CGImageGetHeight(j->frame->image));CGRect clipped=CGRectIntersection(j->crop,CGRectMake(0,0,CGImageGetWidth(j->frame->image),CGImageGetHeight(j->frame->image)));if(CGRectIsEmpty(clipped)){delete j;napi_throw_error(e,nullptr,"无效的图片范围");return nullptr;}j->crop=clipped;napi_value p,name=js(e,@"capture-pixels");napi_create_promise(e,&j->promise,&p);napi_create_async_work(e,nullptr,name,pixelsRun,pixelsDone,j,&j->work);napi_queue_async_work(e,j->work);return p;}
static napi_value show(napi_env e,napi_callback_info info) {
 size_t n=1;napi_value a[1];napi_get_cb_info(e,info,&n,a,nullptr,nullptr);
 NSDictionary*d=json(e,a[0]);auto f=frames.find([d[@"frameId"] UTF8String]);
 if(f==frames.end()){napi_throw_error(e,nullptr,"截图会话已结束");return nullptr;}
 view.imageFrame=f->second;view.session=d[@"session"];view.mode=d[@"mode"];
 view.windows=d[@"windows"]?:@[];view.candidates=d[@"candidates"]?:@[];
 view.fixedSize=CGSizeMake([d[@"fixedSize"][@"width"] doubleValue],[d[@"fixedSize"][@"height"] doubleValue]);
 view.chosen=nil;view.options=@[];view.frozen=NO;view.message=@"";
 view.dragging=NO;view.pressed=NO;view.firstDraw=NO;view.started=now();
 view.lastHover=CGPointMake(-100,-100);
 CGRect b=f->second->bounds;CGFloat desktopTop=NSScreen.screens[0].frame.size.height;
 NSRect placement=NSMakeRect(b.origin.x,desktopTop-b.origin.y-b.size.height,b.size.width,b.size.height);
 activeDisplayId=d[@"displayId"]?[d[@"displayId"] unsignedIntValue]:0;
 activeScreenFrame=NSZeroRect;
 CGPoint center=CGPointMake(NSMidX(placement),NSMidY(placement));
 for(NSScreen*s in NSScreen.screens){
  uint32_t did=[s.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
  if(activeDisplayId?did==activeDisplayId:NSPointInRect(center,s.frame)){
   activeDisplayId=did;activeScreenFrame=s.frame;break;
  }
 }
 allowDisplaySwitch=[d[@"allowDisplaySwitch"] boolValue];
 withoutCaptureAnimation(^{
   if(!NSEqualRects(panel.frame,placement)){
     if(panel.isVisible)[panel orderOut:nil];
     [panel setFrame:placement display:NO];
   }
   [view setFrameSize:b.size];
   view.backdrop.frame=view.bounds;view.backdrop.contents=(__bridge id)f->second->image;
   view.backdrop.contentsScale=f->second->scale;view.crosshair.frame=view.bounds;
   CGFloat scale=panel.backingScaleFactor;
   view.sizeLabel.contentsScale=scale;
   view.loupe.sublayers[3].contentsScale=scale;
   view.loupe.sublayers[4].contentsScale=scale;
   NSPoint mouse=[view convertPoint:[panel convertPointFromScreen:NSEvent.mouseLocation] fromView:nil];
   view.point=d[@"pointer"]?CGPointMake([d[@"pointer"][@"x"] doubleValue],[d[@"pointer"][@"y"] doubleValue]):mouse;
   view.selected=CGRectZero;[view buildGuide];[view update];[view layoutSubtreeIfNeeded];
   [panel makeKeyAndOrderFront:nil];[panel makeFirstResponder:view];
   [panel invalidateCursorRectsForView:view];
   [view setNeedsDisplay:YES];[view displayIfNeeded];
 });
 startDisplayMonitors();
 [CATransaction flush];
 preparePixels(f->second);
 return nullptr;
}
static napi_value update(napi_env e,napi_callback_info info){size_t n=1;napi_value a[1];napi_get_cb_info(e,info,&n,a,nullptr,nullptr);NSDictionary*d=json(e,a[0]);if(![view.session isEqual:d[@"session"]])return nullptr;if(d[@"candidates"]){view.candidates=d[@"candidates"];if(view.frozen&&!d[@"message"]&&!d[@"resume"]){[view flushVisualUpdate];return nullptr;}}if(d[@"message"]){view.message=d[@"message"];view.frozen=YES;[view buildGuide];}if(d[@"resume"]){view.frozen=NO;view.message=@"";[view buildGuide];}[view update];return nullptr;}
static napi_value hide(napi_env,napi_callback_info){stopDisplayMonitors();activeDisplayId=0;allowDisplaySwitch=NO;[CATransaction begin];[CATransaction setDisableActions:YES];[panel orderOut:nil];view.needsVisualUpdate=NO;view.pressed=NO;view.dragging=NO;view.frozen=YES;view.imageFrame=nullptr;view.windows=@[];view.candidates=@[];view.options=@[];view.chosen=nil;view.backdrop.contents=nil;if(view.loupe.sublayers.count)view.loupe.sublayers[0].contents=nil;[CATransaction commit];[CATransaction flush];return nullptr;}
static napi_value focus(napi_env,napi_callback_info){if(view.imageFrame){[panel makeKeyAndOrderFront:nil];[panel makeFirstResponder:view];}return nullptr;}
static napi_value releaseFrame(napi_env e,napi_callback_info info){size_t n=1;napi_value a[1];napi_get_cb_info(e,info,&n,a,nullptr,nullptr);frames.erase(text(e,a[0]).UTF8String);return nullptr;}
static napi_value invalidate(napi_env,napi_callback_info){
 {
  std::lock_guard<std::mutex> lock(contentMutex);
  cachedContent=nil;
  knownAbsentExcludes.clear();
 }
 if(CGPreflightScreenCaptureAccess())dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{getContent(true);});
 return nullptr;
}
// A screen-sized editor must replace the picker at its final size on the first frame.
static napi_value setInlinePresentation(napi_env env,napi_callback_info info){
 size_t argc=2,length=0; napi_value args[2]; void* bytes=nullptr; bool isInline=false;
 napi_get_cb_info(env,info,&argc,args,nullptr,nullptr);
 if(argc!=2||napi_get_buffer_info(env,args[0],&bytes,&length)!=napi_ok||length!=sizeof(void*)||
    napi_get_value_bool(env,args[1],&isInline)!=napi_ok){napi_throw_type_error(env,nullptr,"Invalid editor window");return nullptr;}
 NSView* content=(__bridge NSView*)(*(void**)bytes);
 content.window.animationBehavior=isInline?NSWindowAnimationBehaviorNone:NSWindowAnimationBehaviorDefault;
 return nullptr;
}
static napi_value windowID(napi_env e,napi_callback_info info){size_t n=1;napi_value a[1];napi_get_cb_info(e,info,&n,a,nullptr,nullptr);void*bytes;size_t length;napi_get_buffer_info(e,a[0],&bytes,&length);NSView*windowView=(__bridge NSView*)(*(void**)bytes);napi_value value;napi_create_uint32(e,(uint32_t)windowView.window.windowNumber,&value);return value;}
static void freeImage(void*info,const void*,size_t){delete (std::vector<unsigned char>*)info;}
static napi_value createFrame(napi_env e,napi_callback_info info){size_t n=1;napi_value a[1],data;napi_get_cb_info(e,info,&n,a,nullptr,nullptr);size_t width=num(e,a[0],"width"),height=num(e,a[0],"height");napi_get_named_property(e,a[0],"data",&data);void*bytes;size_t length;if(napi_get_buffer_info(e,data,&bytes,&length)!=napi_ok||!width||!height||length!=width*height*4){napi_throw_error(e,nullptr,"无效的图片像素");return nullptr;}auto*storage=new std::vector<unsigned char>((unsigned char*)bytes,(unsigned char*)bytes+length);CGDataProviderRef provider=CGDataProviderCreateWithData(storage,storage->data(),length,freeImage);CGColorSpaceRef space=srgbColorSpace();auto frame=std::make_shared<Frame>();frame->image=CGImageCreate(width,height,8,32,width*4,space,kCGBitmapByteOrder32Little|kCGImageAlphaPremultipliedFirst,provider,nullptr,false,kCGRenderingIntentDefault);CGDataProviderRelease(provider);frame->bounds=CGRectMake(num(e,a[0],"logicalX",0),num(e,a[0],"logicalY",0),num(e,a[0],"logicalWidth",width),num(e,a[0],"logicalHeight",height));frame->scale=width/frame->bounds.size.width;NSString*id=NSUUID.UUID.UUIDString;frames[id.UTF8String]=frame;napi_value out;napi_create_object(e,&out);napi_set_named_property(e,out,"id",js(e,id));set(e,out,"width",width);set(e,out,"height",height);set(e,out,"scale",frame->scale);set(e,out,"hostTimeMs",CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock()))*1000);napi_set_named_property(e,out,"bounds",rectJS(e,frame->bounds));return out;}
static napi_value render(napi_env e,napi_callback_info){[view flushVisualUpdate];[view displayIfNeeded];size_t width=llround(view.bounds.size.width*2),height=llround(view.bounds.size.height*2);std::vector<unsigned char>bytes(width*height*4);CGColorSpaceRef space=srgbColorSpace();CGContextRef ctx=CGBitmapContextCreate(bytes.data(),width,height,8,width*4,space,kCGBitmapByteOrder32Little|kCGImageAlphaPremultipliedFirst);CGContextTranslateCTM(ctx,0,height);CGContextScaleCTM(ctx,2,-2);[view.layer renderInContext:ctx];CGContextRelease(ctx);napi_value out,data;napi_create_object(e,&out);set(e,out,"width",width);set(e,out,"height",height);napi_create_buffer_copy(e,bytes.size(),bytes.data(),nullptr,&data);napi_set_named_property(e,out,"data",data);return out;}
static napi_value snapshot(napi_env e,napi_callback_info){
 [view flushVisualUpdate];
 napi_value o;napi_create_object(e,&o);set(e,o,"visible",panel.isVisible);set(e,o,"focused",panel.isKeyWindow);set(e,o,"frameCount",frames.size());set(e,o,"windowId",panel.windowNumber);napi_set_named_property(e,o,"session",js(e,view.session?:@""));napi_set_named_property(e,o,"mode",js(e,view.mode?:@""));napi_set_named_property(e,o,"selection",rectJS(e,view.selected));napi_set_named_property(e,o,"bounds",rectJS(e,view.bounds));
 set(e,o,"showCrosshair",view.showCrosshair);set(e,o,"crosshairVisible",!view.crosshair.hidden&&panel.isVisible);set(e,o,"loupeMagnification",view.loupeMagnification);napi_set_named_property(e,o,"loupeColorFormat",js(e,view.loupeColorFormat));
 set(e,o,"showLoupeGrid",view.showLoupeGrid);set(e,o,"loupeGridVisible",panel.isVisible&&view.imageFrame&&!view.loupe.hidden&&!view.loupeGrid.hidden&&view.loupeGrid.path&&!CGPathIsEmpty(view.loupeGrid.path));napi_set_named_property(e,o,"loupeGrid",rectJS(e,[view.loupeGrid convertRect:view.loupeGrid.bounds toLayer:view.layer]));set(e,o,"loupeGridStep",view.loupeGridStep);set(e,o,"loupeGridOffset",view.loupeGridOffset);set(e,o,"loupeGridLineWidth",view.loupeGrid.lineWidth);set(e,o,"loupeRasterScale",view.loupeGrid.contentsScale);
 if(view.loupe.sublayers.count>4){NSAttributedString*value=((CATextLayer*)view.loupe.sublayers[3]).string;NSAttributedString*position=((CATextLayer*)view.loupe.sublayers[4]).string;napi_set_named_property(e,o,"color",js(e,value.string?:@""));napi_set_named_property(e,o,"position",js(e,position.string?:@""));napi_set_named_property(e,o,"loupe",rectJS(e,view.loupe.frame));set(e,o,"colorTextWidth",value.size.width);for(NSString*key in @[@"loupePicture",@"loupeCenter",@"colorBounds"]){NSUInteger index=[key isEqual:@"loupePicture"]?0:[key isEqual:@"loupeCenter"]?1:3;CGRect r=CGRectOffset(view.loupe.sublayers[index].frame,view.loupe.frame.origin.x,view.loupe.frame.origin.y);napi_set_named_property(e,o,key.UTF8String,rectJS(e,r));}}
 return o;
}
static void cleanup(void*){stopDisplayMonitors();activeDisplayId=0;allowDisplaySwitch=NO;[panel orderOut:nil];view.imageFrame=nullptr;frames.clear();view=nil;panel=nil;if(events){napi_release_threadsafe_function(events,napi_tsfn_abort);events=nullptr;}{std::lock_guard<std::mutex> lock(contentMutex);cachedContent=nil;cachedContentFailure=nil;knownAbsentExcludes.clear();}}
static napi_value init(napi_env e,napi_value exports){napi_property_descriptor defs[]={
 {"encodePng",nullptr,encodePng,nullptr,nullptr,nullptr,napi_default,nullptr},{"createFrame",nullptr,createFrame,nullptr,nullptr,nullptr,napi_default,nullptr},{"render",nullptr,render,nullptr,nullptr,nullptr,napi_default,nullptr},{"warmup",nullptr,warmup,nullptr,nullptr,nullptr,napi_default,nullptr},{"capture",nullptr,capture,nullptr,nullptr,nullptr,napi_default,nullptr},{"pixels",nullptr,pixels,nullptr,nullptr,nullptr,napi_default,nullptr},{"show",nullptr,show,nullptr,nullptr,nullptr,napi_default,nullptr},{"update",nullptr,update,nullptr,nullptr,nullptr,napi_default,nullptr},{"hide",nullptr,hide,nullptr,nullptr,nullptr,napi_default,nullptr},{"focus",nullptr,focus,nullptr,nullptr,nullptr,napi_default,nullptr},{"release",nullptr,releaseFrame,nullptr,nullptr,nullptr,napi_default,nullptr},{"invalidate",nullptr,invalidate,nullptr,nullptr,nullptr,napi_default,nullptr},{"setInlinePresentation",nullptr,setInlinePresentation,nullptr,nullptr,nullptr,napi_default,nullptr},{"windowID",nullptr,windowID,nullptr,nullptr,nullptr,napi_default,nullptr},{"snapshot",nullptr,snapshot,nullptr,nullptr,nullptr,napi_default,nullptr}};napi_define_properties(e,exports,sizeof(defs)/sizeof(defs[0]),defs);napi_add_env_cleanup_hook(e,cleanup,nullptr);return exports;}
NAPI_MODULE(NODE_GYP_MODULE_NAME,init)
