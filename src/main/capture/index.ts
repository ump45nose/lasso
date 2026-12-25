import type { RecordingMode } from '../../shared/recording';
import { RegionStore } from './region-store';
import { regionPixels,regionPoints,validPixelRegion } from '../../shared/region-geometry';
import { validateRegionPreset,type RegionPreset,type CustomCaptureRequest } from '../../shared/capture-regions';
import { contentImage, decorateScreenshot, copyFile, copyImage, copyPath, copyPng, decodeFrameImage, deliverImage, encodeScreenshot, exportMode, flattenBackground, runAfterSaveAction, saveAutomaticScreenshot } from './output';
import { validateAnnotationMemory, type AnnotationStyleMemory, type ScreenshotSettings, type ScreenshotOutputFormat, type ScreenshotExportContentMode } from '../../shared/screenshot-settings';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, powerMonitor, screen, shell, systemPreferences } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, NativeImage } from 'electron';
import { join } from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { CaptureFrame, CaptureMode, CaptureRect, EditorCheckpoint, ExportAction, ScreenshotState, ScrollCaptureAction } from '../../shared/capture';
import { isInitialRegion, pixelRect } from '../../shared/capture';
import { encodeHistoryPng, updateNativeAppearance, loadNativeCapture, excludedCaptureWindows, type NativeCapture, type NativeFrame, type NativeCaptureEvent } from './native';
import { clip } from './candidates';
import { CandidateDetection } from './candidate-detection';
import { RecordingCapture } from './recording-capture';
import { OCRService, visionOCR } from './ocr';
import { editorSettings, handleEditorServices, validCrop, type EditorExternal, type EditorSession } from './editor-services';
import { imageDocument, normalizeRegionAnnotations, validateAnnotations, type PinnedDocument } from './document';
import { CaptureHistoryStore } from './history-store';
import { PinManager } from './pins';
import { ScrollSession, type ScrollReply } from './scroll-session';
import type { LocalImageSource } from './local-images';
import { CaptureEfficiencyControl, CaptureReselectRequiredError, bindDisplay, sameCaptureDisplay } from './efficiency-control';
import type { Settings } from '../../shared/contracts';
import type { CaptureDisplayBinding, SuccessfulCaptureArea } from '../../shared/capture-efficiency';
import { setWindowPresence } from '../window-presence';
import { ignoresApplication } from '../selection';
import { nativeAx, type NativeAx } from '../native-ax';
import { IdleSleep, IdleWindowTimer } from '../idle-sleep';
import { closeOnCommandW, fromMainFrame, result, sealLocal } from '../ipc';
import type { MemorySettings } from '../../shared/memory';
import type { IntelligenceService } from './intelligence';
export class CaptureManager {
  private recording: RecordingCapture;
  private regionsStore:RegionStore;
  private customRequest:CustomCaptureRequest|undefined;
  private scrollPreparing=false;
  private scrollRequested=false;
  private sourceApp='';
  private pendingCopy=false;
  private win: BrowserWindow | null=null;
  private cachedWindow: BrowserWindow | null=null;
  private windowReady: Promise<BrowserWindow> | null=null;
  private presented=false;
  private restoreWindow=false;
  private idle: IdleSleep;
  private destroyIdle: IdleWindowTimer;
  private readonly destroyIdleMs = Number(process.env.LASSO_CAPTURE_IDLE_MS) > 0 ? Number(process.env.LASSO_CAPTURE_IDLE_MS) : 2 * 60_000;
  private sleepJob: Promise<void> | null=null;
  private waking=false;
  private checkpointReply: ((value:EditorCheckpoint|null)=>void) | null=null;
  private suspended: {directory:string;bounds:Electron.Rectangle;sources:{key:string;file:string;rect?:CaptureRect}[]} | null=null;
  private sleepDirectory=join(app.getPath('userData'),'capture-sleep');
  private state: ScreenshotState | null=null;
  private image: NativeImage | null=null;
  private initialRegionPng:Promise<Buffer>|null=null;
  private imageTask: Promise<NativeImage>|null=null;
  private imageLoader: (()=>Promise<NativeImage>)|null=null;
  private native: NativeCapture;
  private screenFrame: NativeFrame | null=null;
  private displayFrames=new Map<number,{display:Electron.Display;frame:NativeFrame}>();
  private pendingDisplayCaptures=new Map<number,Promise<{display:Electron.Display;frame:NativeFrame}|null>>();
  private targetSwitchDisplayId: number | null=null;
  private ownedFrames=new Set<string>();
  private pixelSources=new Map<string,{frame:NativeFrame;rect?:CaptureRect}>();
  private handoff: (()=>Promise<void>) | null=null;
  private appearanceKey='';
  private startedAt=0;
  private selectedAt=0;
  private timing: Record<string,number>={};
  private screenPermission=false;
  private preferences!: ScreenshotSettings;
  private automaticReady: (() => void) | null=null;
  private automaticGeneration=0;
  private completedEdit: string | null=null;
  private automaticStarted=false;
  private bounds: CaptureRect={x:0,y:0,width:1,height:1};
  private displayId: number | null=null;
  private captureDisplay: CaptureDisplayBinding | null=null;
  private ax: NativeAx;
  private detection: CandidateDetection;
  private busy=false;
  private disposed=false;
  private epoch=0;
  private editRevision=0;
  private exporting=false;
  private grabbing=false;
  private editorKey: string | null=null;
  private localSource: LocalImageSource | null=null;
  private scroll: ScrollSession | null=null;
  private scrollFinishing=false;
  private scrollEditing=false;
  readonly pins: PinManager;
  readonly history: CaptureHistoryStore;
  private historyId?: string;
  private historyOCR?: { id: string; revision: number; lines: { x: number; y: number; width: number; height: number; text: string }[] };
  readonly efficiency=new CaptureEfficiencyControl({
    displays:()=>screen.getAllDisplays().map(bindDisplay),
    capture:async request=>{
      const acquired=await this.start(request.mode==='repeat'?'area':request.mode,request);
      return request.signal.aborted||!acquired?null:{};
    }
  },area=>{this.regionsStore.remember(area);if(this.customRequest?.presetId)this.regionsStore.place(this.customRequest.presetId,area);});
  private systemResume=()=>{if(this.screenPermission||systemPreferences.getMediaAccessStatus('screen')==='granted')this.native.invalidate();};
  private displayAdded=()=>{this.native.invalidate();};
  private displayRemoved=(_event:Electron.Event,display:Electron.Display)=>{if(display.id===this.displayId||this.displayFrames.has(display.id)||this.pendingDisplayCaptures.has(display.id))this.displayChanged();else this.native.invalidate();};
  private displayMetrics=(_event:Electron.Event,display:Electron.Display,metrics:string[])=>{if(metrics.some(metric=>['bounds','scaleFactor','rotation'].includes(metric))){if(display.id===this.displayId||this.displayFrames.has(display.id)||this.pendingDisplayCaptures.has(display.id))this.displayChanged();else this.native.invalidate();}};
  private displayChanged(){
    this.native.invalidate();
    if(this.state?.phase==='selecting'){this.cancel();return;}
    if(this.state?.phase==='scrolling'){const session=this.scroll;void this.finishScroll('显示配置已变化，采集已结束；已匹配结果保留。').catch(error=>{if(this.scroll!==session)return;if(!session?.metadata.segments)this.cancel(true);else this.scrollError(error);});return;}
    if(this.state?.presentation==='inline'){this.cancel();return;}
    if(this.win&&!this.win.isDestroyed()){const display=screen.getDisplayMatching(this.win.getBounds());this.displayId=display.id;this.win.setBounds(display.workArea);}
  }
  private stopEditorServices: ()=>void;
  private ocr=new OCRService((id,revision)=>this.state?.phase==='result'&&this.state.editId===id&&this.editRevision===revision);
  constructor(private receive: (image: NativeImage, presetId?: string)=>Promise<void>, private before:()=>boolean, private after:(restore?:boolean)=>void, private receiveText:(text:string, presetId?: string)=>Promise<void>, private changed:()=>void, private settings:()=>ScreenshotSettings, private notice:(message:string)=>void,private appearance:()=>Pick<Settings,'fonts'|'importedFonts'|'editorShortcuts'|'ignoredApps'|'toolbarTools'|'mouseActions'>,memory:()=>MemorySettings,private savePreferences:(settings:ScreenshotSettings)=>void,private intelligence:()=>IntelligenceService,private external:EditorExternal={}) {
    rmSync(this.sleepDirectory,{recursive:true,force:true});
    this.idle=new IdleSleep(memory,async()=>{if(!this.sleepJob){this.sleepJob=this.suspendEditor();try{await this.sleepJob;}finally{this.sleepJob=null;}}});
    this.destroyIdle=new IdleWindowTimer({
      delayMs:()=>this.destroyIdleMs,
      isHidden:()=>Boolean(this.cachedWindow&&!this.cachedWindow.isDestroyed()&&!this.cachedWindow.isVisible()&&!this.presented),
      isBusy:()=>Boolean(
        this.busy||this.grabbing||this.exporting||this.waking||this.sleepJob||this.handoff||this.automaticReady||
        this.scrollPreparing||this.scroll||this.scrollFinishing||this.scrollEditing||
        this.ocr.busy||this.recording.busy||this.efficiency.state.phase!=='idle'||
        this.win||(this.state&&!this.suspended)
      ),
      destroy:()=>{
        const win=this.cachedWindow;
        if(!win||this.win)return;
        this.cachedWindow=null;
        this.windowReady=null;
        if(!win.isDestroyed())win.destroy();
        console.info('[memory] editor window destroyed after idle');
      }
    });
    this.regionsStore=new RegionStore(join(app.getPath('userData'),'capture-regions.json'),()=>this.settings().rememberRegionAcrossLaunches);
    if(this.regionsStore.last)this.efficiency.restoreArea(this.regionsStore.last);
    this.ax=nativeAx();
    const initialAppearance=this.nativeAppearanceConfig();
    this.appearanceKey=initialAppearance.key;
    this.native=loadNativeCapture(event=>this.nativeEvent(event),initialAppearance.settings,initialAppearance.screenshot);
    this.detection=new CandidateDetection({native:this.native,ax:this.ax,state:()=>this.state,bounds:()=>this.bounds});
    this.recording=new RecordingCapture({native:this.native,ax:this.ax,settings,active:()=>this.active,before,after,configureNativeAppearance:()=>this.configureNativeAppearance(),candidateWindows:()=>this.candidateWindows()});
    this.screenPermission=systemPreferences.getMediaAccessStatus('screen')==='granted';
    this.history=new CaptureHistoryStore(join(app.getPath('userData'),'capture-history'),()=>this.settings().history);
    this.pins=new PinManager({...external,image:receive,text:receiveText,suppress:()=>this.after(),changed,preferences:()=>this.settings(),generalSettings:()=>this.appearance(),saveAnnotationMemory:memory=>this.saveAnnotationMemory(memory),canEdit:()=>!this.active,intelligence:()=>this.intelligence(),saveWorkspaceSettings:pinWorkspace=>this.savePreferences({...this.settings(),pinWorkspace}),recordHistory:async(document,id)=>{void this.history.add(document,{id,captureKind:'pin'}).catch(error=>this.notice('截图历史保存失败：'+(error as Error).message));}});
    const owns=(e:IpcMainEvent|IpcMainInvokeEvent)=>fromMainFrame(e,this.cachedWindow);
    const assert=(e:IpcMainEvent|IpcMainInvokeEvent)=>{if(!owns(e))throw new Error('截图操作只允许截图窗口调用');};
    ipcMain.handle('screenshot:checkpoint',(e,editId:string,checkpoint:EditorCheckpoint|null)=>{assert(e);if(this.state?.editId===editId)this.checkpointReply?.(checkpoint);});
    ipcMain.handle('screenshot:state',e=>{assert(e);return this.suspended?null:this.editorState();});
    ipcMain.handle('screenshot:save-annotation-memory',(e,memory:AnnotationStyleMemory)=>{if(owns(e))this.saveAnnotationMemory(memory);else this.pins.saveAnnotationMemory(e,memory);});
    ipcMain.handle('screenshot:region',(e,r:{id:string;revision:number;crop:CaptureRect})=>{assert(e);this.acceptVersion(r.id,r.revision);const context=this.state!.editableRegion;if(!context||!validPixelRegion(r.crop,context.sourceSize))throw Error('无效的截图区域');this.assertCaptureDisplay();if(['x','y','width','height'].every(k=>context.currentCrop[k as keyof CaptureRect]===r.crop[k as keyof CaptureRect]))return;context.currentCrop={...r.crop};this.efficiency.rememberSuccessfulArea({display:context.display,rect:regionPoints(r.crop,context.display.bounds,context.sourceSize),kind:this.state!.captureKind==='rect'?'rect':'area'});});
    ipcMain.handle('screenshot:last-region',e=>{assert(e);const area=this.efficiency.rememberedArea,context=this.state?.editableRegion;return area&&context&&sameCaptureDisplay(area.display,context.display)?regionPixels(area.rect,context.display.bounds,context.sourceSize):null;});
    ipcMain.handle('screenshot:clear-region',e=>{assert(e);this.clearRegion();});
    ipcMain.handle('screenshot:start-scroll',(e,crop:CaptureRect)=>{assert(e);return result(async()=>{const c=this.state?.editableRegion;if(!c||!validPixelRegion(crop,c.sourceSize))throw Error('无效的滚动选区');await this.startScroll(regionPoints(crop,c.display.bounds,c.sourceSize));});});
    ipcMain.handle('screenshot:save-region-preset',(e,p:RegionPreset)=>{assert(e);this.saveRegionPreset(p);const c=this.state?.editableRegion;if(c)this.regionsStore.place(p.id,{display:c.display,rect:regionPoints(c.currentCrop,c.display.bounds,c.sourceSize),kind:'rect'});});

    ipcMain.on('screenshot:ready',async(e,id:string,editId:string)=>{
      const win=this.win;
      if(!owns(e)||!win||this.state?.id!==id||this.state.phase!=='result'||this.state.editId!==editId||this.presented)return;
      if(this.state.editableRegion){
        if(!win.isVisible())win.showInactive();
        let hasFrame=false;
        try{
          const frame=await win.webContents.capturePage({x:0,y:0,width:1,height:1});
          hasFrame=!frame.isEmpty();
        }catch{
          // Only a visible picker can offer retry. Otherwise reveal the editor.
        }
        // Reselecting or starting a scroll can change phase without changing the edit ID.
        if(this.win!==win||this.state?.phase!=='result'||this.state.editId!==editId||this.presented)return;
        if(!hasFrame&&this.native.snapshot().visible){
          this.hideEditor();
          this.native.update({session:id,message:'编辑器未能显示，请重试或取消'});
          return;
        }
      }
      win.setOpacity(1);this.presented=true;
      win.show();app.focus({steal:true});win.focus();this.native.hide();this.handoff=null;
      if(this.pendingCopy){this.pendingCopy=false;this.state.copyIntent=(this.state.copyIntent??0)+1;this.publish();}
      this.timing.editorReady=performance.now()-this.startedAt;this.timing.handoff=this.selectedAt?performance.now()-this.selectedAt:0;
      console.info('[capture-timing]',JSON.stringify(this.timing));
      const automatic=this.automaticReady;this.automaticReady=null;if(automatic)setImmediate(automatic);
    });
    ipcMain.handle('screenshot:pixels',async(e,request:{sessionId:string;frameId:string})=>{
      assert(e);const state=this.state;
      if(!state||state.id!==request?.sessionId||![state.imageFrame,state.backdropFrame].includes(request.frameId))throw Error('截图图片已失效');
      const source=this.pixelSources.get(request.frameId);if(!source)throw Error('截图图片已释放');
      const pixels=await this.native.pixels(source.frame.id,{format:'rgba',rect:source.rect});
      if(this.state!==state||state.id!==request.sessionId)throw Error('截图会话已结束');
      this.timing.pixelsReady=performance.now()-this.startedAt;return pixels;
    });
    ipcMain.handle('screenshot:action',(e,a:string)=>{assert(e);return result(()=>this.action(a));});
    ipcMain.handle('screenshot:scroll-action',(e,a:ScrollCaptureAction)=>{assert(e);return result(()=>this.scrollAction(a));});
    ipcMain.on('screenshot:load-error',(e,id:string)=>{
      if(!owns(e)||this.state?.editId!==id)return;
      if(this.native.snapshot().visible){
        this.hideEditor();
        this.native.update({session:this.state.id,message:'编辑器未能准备好，请重试或取消'});
      }else{
        this.win?.setOpacity(1);this.win?.show();app.focus({steal:true});this.win?.focus();
      }
    });
    ipcMain.handle('screenshot:export',(e,frame:CaptureFrame,action:ExportAction,format:ScreenshotOutputFormat,contentMode?:ScreenshotExportContentMode,presetId?:string)=>{assert(e);return result(()=>this.exportFrame(frame,action,format,contentMode,presetId));});
    const session=(e:IpcMainEvent|IpcMainInvokeEvent):EditorSession=>{assert(e);return {
      edit:()=>{const s=this.state;if(s?.phase!=='result'||!s.selection)throw Error('截图编辑会话已结束');return {id:s.editId,revision:this.editRevision};},
      check:(id,revision)=>this.assertVersion(id,revision),
      accept:(id,revision)=>this.acceptVersion(id,revision),
      frame:frame=>this.frameImage(frame),
      current:(id,revision)=>owns(e)&&this.state?.phase==='result'&&this.state.editId===id&&this.editRevision===revision,
      ocr:this.ocr,
      textSent:id=>{if(this.state?.editId===id)this.cancel();},
      recognized:result=>{if(this.state?.editId===result.id&&this.editRevision===result.revision)this.historyOCR={id:result.id,revision:result.revision,lines:result.lines.map(({x,y,width,height,text})=>({x,y,width,height,text}))};}
    };};
    this.stopEditorServices=handleEditorServices({recognize:'screenshot:recognize',analyze:'screenshot:analyze',visionLanguage:'screenshot:vision-language',previewFormula:'screenshot:preview-formula',openURL:'screenshot:open-url',exportTable:'screenshot:export-table',pinFormula:'screenshot:pin-formula',copyText:'screenshot:copy-text',sendText:'screenshot:send-text',fastText:'screenshot:fast-text',noteText:'screenshot:note-text',invalidateOCR:'screenshot:invalidate-ocr'},session,{...external,settings:()=>this.settings(),intelligence:()=>this.intelligence(),suppress:()=>this.after(),text:(text,presetId)=>this.receiveText(text,presetId)});
    screen.on('display-added',this.displayAdded);
    screen.on('display-removed',this.displayRemoved);
    screen.on('display-metrics-changed',this.displayMetrics);
    powerMonitor.on('resume',this.systemResume);
    powerMonitor.on('unlock-screen',this.systemResume);
    app.on('did-resign-active',this.appVisibility);
    app.on('did-become-active',this.appVisibility);
  }
  /** Preload the renderer without claiming it or retaining a capture. */
  warmEditor(){
    if(this.disposed||this.cachedWindow||!Object.values(this.settings().actions).some(action=>action.show))return;
    void this.prepareWindow().catch(error=>console.warn('[memory] editor preparation',error.message));
  }
  private prepareWindow():Promise<BrowserWindow>{
    this.destroyIdle.cancel();
    if(this.cachedWindow?.isDestroyed()){this.cachedWindow=null;this.windowReady=null;}
    if(this.cachedWindow&&this.state)this.cachedWindow.webContents.setBackgroundThrottling(false);
    if(this.sleepJob)return this.sleepJob.then(()=>this.prepareWindow());
    if(this.windowReady)return this.windowReady;
    const win=new BrowserWindow({width:760,height:500,frame:false,show:false,backgroundColor:'#242320',resizable:false,movable:false,fullscreenable:false,hasShadow:false,enableLargerThanScreen:true,webPreferences:{preload:join(__dirname,'capture-preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
    this.cachedWindow=win;
    // On macOS hiding an unfocused window may emit neither hide nor blur.
    for(const event of ['NSWindowDidChangeOcclusionStateNotification','NSApplicationDidHideNotification','NSApplicationDidUnhideNotification']){
      const subscription=systemPreferences.subscribeLocalNotification(event,()=>{
        if(this.presented&&this.win===win)this.appVisibility();
      });
      win.once('closed',()=>systemPreferences.unsubscribeLocalNotification(subscription));
    }
    win.on('show',this.appVisibility);win.on('hide',this.appVisibility);win.on('minimize',this.appVisibility);win.on('restore',this.appVisibility);win.on('blur',this.appVisibility);
    sealLocal(win.webContents);
    closeOnCommandW(win);
    win.on('close',event=>{if(!this.disposed){event.preventDefault();this.cancel(this.state?.origin==='clipboard');}});
    win.on('closed',()=>{if(this.win===win)this.release();if(this.cachedWindow===win){this.cachedWindow=null;this.windowReady=null;this.destroyIdle.cancel();}});
    this.windowReady=win.loadFile(join(__dirname,'renderer/index.html'),{query:{surface:'screenshot'}}).then(()=>{
      this.updateIdle();
      return win;
    }).catch(error=>{win.destroy();throw error;});
    return this.windowReady;
  }
  /** Preparing the reusable renderer does not give an ended capture ownership of that window. */
  private claimWindow(win: BrowserWindow, state: ScreenshotState, epoch: number): boolean {
    if (this.disposed || this.state !== state || this.epoch !== epoch) return false;
    this.win = win;
    return true;
  }
  get active(){return this.recording.busy||this.busy||Boolean(this.state)||Boolean(this.win)||this.efficiency.state.phase!=='idle';}
  cancelRecordingSelection(){this.recording.cancelSelection();}
  releaseRecording(restore=false){this.recording.release(restore);}
  prepareRecording(mode:RecordingMode,bounds?:CaptureRect){return this.recording.prepare(mode,bounds);}
  captureRecordingFrame(mode:RecordingMode,bounds:CaptureRect){return this.recording.captureFrame(mode,bounds);}
  get sleeping(){return Boolean(this.suspended);}
  focus(){if(this.state?.phase==='selecting'){this.native.focus();return;}if(this.suspended||this.sleepJob){void this.resumeEditor().catch(error=>this.notice('编辑器恢复失败：'+error.message));return;}if(this.presented&&this.win&&!this.win.isDestroyed()){if(this.win.isMinimized())this.win.restore();this.win.show();app.focus({steal:true});this.win.focus();}}
  memoryChanged(){this.idle.refresh();}
  private appVisibility=()=>{setImmediate(()=>this.updateIdle());};
  private updateIdle(){
    const w=this.cachedWindow,visible=Boolean(w&&!w.isDestroyed()&&w.isVisible()&&!w.isMinimized()&&!app.isHidden());
    if(w&&!w.isDestroyed()&&!w.webContents.isLoadingMainFrame())w.webContents.setBackgroundThrottling(!visible&&(this.presented||!this.state||!!this.suspended));
    this.idle.active(!w||visible||this.state?.phase!=='result'||!!this.suspended);
    this.destroyIdle.sync();
  }
  private async suspendEditor(){
    const win=this.cachedWindow,s=this.state,epoch=this.epoch;
    const hidden=()=>this.idle.due&&this.cachedWindow===win&&!!win&&!win.isDestroyed()&&(!win.isVisible()||win.isMinimized()||app.isHidden())&&!this.waking;
    if(!win||!hidden()||this.busy||this.grabbing||this.exporting||this.ocr.busy||this.automaticReady||this.suspended||s?.phase!=='result')return;
    const checkpoint=await new Promise<EditorCheckpoint|null>(resolve=>{
      const timeout=setTimeout(()=>done(null),5000);
      const done=(value:EditorCheckpoint|null)=>{clearTimeout(timeout);this.checkpointReply=null;resolve(value);};
      this.checkpointReply=done;win.webContents.send('screenshot:suspend',s.editId);
    });
    if(!checkpoint||!hidden()||epoch!==this.epoch)return;
    const directory=join(this.sleepDirectory,s.id),sources:{key:string;file:string;rect?:CaptureRect}[]=[],files=new Map<string,string>();
    await mkdir(directory,{recursive:true,mode:0o700});
    try{
      for(const [key,source] of this.pixelSources){
        let file=files.get(source.frame.id);
        if(!file){file=source.frame.id+'.png';const p=await this.native.pixels(source.frame.id,{format:'bgra'});const image=nativeImage.createFromBitmap(Buffer.from(p.data.buffer,p.data.byteOffset,p.data.byteLength),{width:p.width,height:p.height});await writeFile(join(directory,file),image.toPNG(),{mode:0o600});files.set(source.frame.id,file);}
        sources.push({key,file,rect:source.rect});
      }
      await writeFile(join(directory,'editor.json'),JSON.stringify(checkpoint),{mode:0o600});
      if(!hidden()||epoch!==this.epoch)return;
      this.suspended={directory,bounds:win.getBounds(),sources};
      this.hideEditor();this.win=null;
      setWindowPresence(win,false);
      win.setAlwaysOnTop(false);
      win.setVisibleOnAllWorkspaces(false,{skipTransformProcessType:true});
      win.webContents.send('screenshot:changed',null);
      this.native.hide();for(const id of this.ownedFrames)this.native.release(id);
      this.ownedFrames.clear();this.displayFrames.clear();this.pendingDisplayCaptures.clear();this.targetSwitchDisplayId=null;this.pixelSources.clear();this.screenFrame=null;this.image=null;this.imageTask=null;this.imageLoader=null;this.initialRegionPng=null;this.ocr.reset();
      delete s.checkpoint;this.updateIdle();
      console.info('[memory] editor sleeping',s.id);
      this.changed();
    }finally{if(this.suspended?.directory!==directory)await rm(directory,{recursive:true,force:true});}
  }
  private async resumeEditor(){
    if(this.waking)return;this.waking=true;this.idle.active(true);
    const restored=new Map<string,NativeFrame>();
    try{
      await this.sleepJob;const saved=this.suspended,s=this.state,epoch=this.epoch;
      if(!saved||!s){this.focus();return;}
      this.startedAt=performance.now();this.selectedAt=0;this.timing={};
      const checkpoint=JSON.parse(await readFile(join(saved.directory,'editor.json'),'utf8')) as EditorCheckpoint;
      for(const source of saved.sources){
        let frame=restored.get(source.file);
        if(!frame){const bytes=await readFile(join(saved.directory,source.file));if(epoch!==this.epoch)return;const image=nativeImage.createFromBuffer(bytes);if(image.isEmpty())throw Error('休眠图片无法读取');frame=this.importFrame(image,s.editableRegion?.display.bounds);restored.set(source.file,frame);}
        this.pixelSources.set(source.key,{frame,rect:source.rect});
      }
      if(epoch!==this.epoch)return;
      s.checkpoint=checkpoint;this.editRevision=checkpoint.revision;
      const source=this.pixelSources.get(s.imageFrame!);if(!source)throw Error('休眠图片已失效');
      if(s.editableRegion)this.screenFrame=source.frame;
      this.imageLoader=async()=>{const pixels=await this.native.pixels(source.frame.id,{format:'bgra',rect:s.imageCrop??source.rect});return nativeImage.createFromBitmap(Buffer.from(pixels.data.buffer,pixels.data.byteOffset,pixels.data.byteLength),{width:pixels.width,height:pixels.height});};
      const win=await this.prepareWindow();if(!this.claimWindow(win,s,epoch))return;
      this.configureResult();if(s.presentation==='window')win.setBounds(saved.bounds);
      this.suspended=null;this.publish();
      void rm(saved.directory,{recursive:true,force:true}).catch(error=>console.warn('[memory] sleep cleanup',(error as Error).message));
      console.info('[memory] editor waking',s.id);
      this.changed();
    }catch(error){
      if(this.suspended){this.hideEditor();this.win=null;for(const frame of restored.values()){this.native.release(frame.id);this.ownedFrames.delete(frame.id);}this.pixelSources.clear();this.screenFrame=null;}
      throw error;
    }finally{this.waking=false;this.updateIdle();}
  }
  closeFocused(){if(this.native.snapshot().focused){this.cancel();return true;}if(this.pins.closeFocused())return true;if(this.win&&BrowserWindow.getFocusedWindow()===this.win){this.win.close();return true;}return false;}
  supportedLanguages(): string[] { return visionOCR().supportedLanguages(); }
  private nativeAppearanceConfig(){const settings=this.appearance(),{includeCursor,showCrosshair,showLoupeGrid,loupeMagnification,loupeColorFormat}=this.settings(),screenshot={includeCursor,showCrosshair,showLoupeGrid,loupeMagnification,loupeColorFormat};return {settings,screenshot,key:JSON.stringify({fonts:settings.fonts,importedFonts:settings.importedFonts,...screenshot})};}
  private configureNativeAppearance(){const {settings,screenshot,key}=this.nativeAppearanceConfig();if(key!==this.appearanceKey){this.appearanceKey=key;updateNativeAppearance(this.native,settings,screenshot);}}
  private assertCaptureDisplay(){if(!this.captureDisplay||!screen.getAllDisplays().some(display=>sameCaptureDisplay(this.captureDisplay!,bindDisplay(display))))throw new CaptureReselectRequiredError();}
  async start(mode:CaptureMode='area',request?:{area?:SuccessfulCaptureArea;signal:AbortSignal;custom?:CustomCaptureRequest}) {
    if(this.recording.busy)throw Error('请先停止当前录制');
    if(this.disposed||request?.signal.aborted)return false;
    if(this.state){this.focus();return true;}
    if(this.busy)return false;
    this.automaticStarted=false;
    this.customRequest=request?.custom;
    this.busy=true;this.startedAt=performance.now();this.selectedAt=0;this.timing={};
    const epoch=++this.epoch;
    const abort=()=>{if(epoch===this.epoch)this.cancel(true);};
    request?.signal.addEventListener('abort',abort,{once:true});
    try {
      // ScreenCaptureKit enforces revocation; avoid a synchronous TCC query on every shortcut.
      if(!this.screenPermission&&systemPreferences.getMediaAccessStatus('screen')!=='granted') {
        if(!await this.ax.requestScreen()) {
          if(request?.signal.aborted||epoch!==this.epoch)return false;
          const {response}=await dialog.showMessageBox({type:'info',message:'允许 Lasso 录制屏幕以截图',detail:'开启屏幕录制权限后，再从菜单栏选择「截图」。剪贴板图片和划词仍可使用。',buttons:['打开系统设置','取消'],cancelId:1});
          if(response===0)await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
          return false;
        }
      }
      this.screenPermission=true;
      if(request?.signal.aborted||epoch!==this.epoch)return false;
      this.timing.permissionChecked=performance.now()-this.startedAt;
      this.preferences=structuredClone(this.settings());
      this.sourceApp=this.preferences.fileNameTemplate.includes('{app}')?this.ax.frontmostApp().bundleId:'';
      this.configureNativeAppearance();
      const front=mode==='front'?this.candidateWindows(true)[0]:undefined;
      if(mode==='front'&&!front)throw Error('没有可截图的前台窗口');
      const custom=request?.custom;
      const placement=custom?.presetId?this.regionsStore.placements[custom.presetId]:undefined;
      const customDisplay=custom?screen.getAllDisplays().find(d=>d.id===custom.displayId):undefined;
      const bound=placement&&customDisplay&&sameCaptureDisplay(placement.display,bindDisplay(customDisplay))&&Math.round(placement.rect.width*customDisplay.scaleFactor)===custom!.width&&Math.round(placement.rect.height*customDisplay.scaleFactor)===custom!.height?placement:undefined;
      const display=custom?customDisplay:front?screen.getDisplayMatching(front):request?.area?screen.getAllDisplays().find(display=>display.id===request.area!.display.id):screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      if(!display||(request?.area&&!sameCaptureDisplay(request.area.display,bindDisplay(display))))throw new CaptureReselectRequiredError();
      this.captureDisplay=bindDisplay(display);
      this.displayId=display.id;
      this.restoreWindow=this.before();this.timing.hidden=performance.now()-this.startedAt;
      this.bounds=display.bounds;
      const id=randomUUID();
      if(this.disposed||epoch!==this.epoch)return false;
      this.state={id,editId:randomUUID(),width:this.bounds.width,height:this.bounds.height,pixelWidth:0,pixelHeight:0,candidates:[],windows:[],mode:mode==='rect'?'rect':mode==='window'?'window':'area',captureKind:request?.area?.kind??mode,saveFormat:this.preferences.format,phase:'selecting',selection:null,origin:'screen'};
      if(front){this.state.windows=[{...front,x:front.x-this.bounds.x,y:front.y-this.bounds.y}];await this.captureWindow(front.id,this.preferences.shadow);return Boolean(this.state?.imageFrame);}
      const exclude=excludedCaptureWindows(this.native);this.timing.queued=performance.now()-this.startedAt;
      const includeCursor=this.settings().includeCursor;
      const interactiveMulti=!custom&&!request?.area&&mode!=='screen';
      const otherDisplays=interactiveMulti?screen.getAllDisplays().filter(d=>d.id!==display.id):[];
      const captureTask=this.native.capture({displayId:display.id,bounds:display.bounds,includeCursor,exclude});
      if(this.wantsEditorWindow())void this.prepareWindow().catch(error=>console.warn('[memory] editor preparation',error.message));
      const frame=await captureTask;
      if(this.disposed||epoch!==this.epoch){this.native.release(frame.id);return false;}
      this.displayFrames.clear();
      this.pendingDisplayCaptures.clear();
      this.targetSwitchDisplayId=null;
      this.ownedFrames.add(frame.id);
      this.displayFrames.set(display.id,{display,frame});
      this.captureDisplay=bindDisplay(display);
      this.displayId=display.id;
      this.bounds=display.bounds;
      this.assertCaptureDisplay();this.screenFrame=frame;
      this.timing.captured=performance.now()-this.startedAt;this.timing.capture=frame.captureMs;this.timing.nativeQueue=frame.queueMs;this.timing.nativeCompletion=frame.completionMs;this.timing.nativeWork=frame.workMs;
      const {candidates,windows}=this.detection.begin(mode==='rect'||mode==='screen'||request?.area?[]:this.candidateWindows(),mode!=='rect');
      Object.assign(this.state,{width:this.bounds.width,height:this.bounds.height,pixelWidth:frame.width,pixelHeight:frame.height,candidates,windows});
      if(custom){if(custom.width>frame.width||custom.height>frame.height)throw Error('预设尺寸超过此显示器，请换显示器或编辑尺寸');if(bound){await this.select(bound.rect);return true;}this.native.show({frameId:frame.id,session:id,mode:'rect',windows:[],candidates:[],fixedSize:{width:custom.width*this.bounds.width/frame.width,height:custom.height*this.bounds.height/frame.height},displayId:display.id,allowDisplaySwitch:false});return true;}
      if(request?.area){await this.select(request.area.rect);return true;}
      if(mode==='screen'){this.state.captureKind='screen';await this.select({x:0,y:0,width:this.bounds.width,height:this.bounds.height},false);return true;}
      this.native.show({frameId:frame.id,session:id,mode:this.state.mode!,windows,candidates,displayId:display.id,allowDisplaySwitch:otherDisplays.length>0});
      if(otherDisplays.length){
        this.prefetchOtherDisplays(otherDisplays,{epoch,sessionId:id,includeCursor,exclude});
        const cursorNow=screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        if(cursorNow.id!==display.id&&this.pendingDisplayCaptures.has(cursorNow.id))this.switchDisplay(cursorNow.id);
      }
      return true;
    } catch(error){if(this.disposed||epoch!==this.epoch)return false;this.screenPermission=systemPreferences.getMediaAccessStatus('screen')==='granted';this.cancel(true);throw error;}
    finally{request?.signal.removeEventListener('abort',abort);this.busy=false;}
  }
  /** State notifications carry metadata; immutable pixels are read once by frame reference. */
  private editorState(){
    if(this.state)Object.assign(this.state,editorSettings(this.settings(),this.appearance(),this.external.presets?.()),{onlinePeers:this.external.onlinePeers?.(),regionPresets:this.settings().regionPresets});
    return this.state;
  }
  peersChanged(){this.pins.peersChanged();if(!this.suspended)this.publish();}
  private publish(){if(this.state&&this.win&&!this.win.isDestroyed())this.win.webContents.send('screenshot:changed',this.editorState());}
  private saveAnnotationMemory(memory:AnnotationStyleMemory){
    validateAnnotationMemory(memory);
    this.savePreferences({...this.settings(),annotationMemory:memory});
    if(this.preferences)this.preferences.annotationMemory=memory;
  }
  private candidateWindows(frontOnly=false){
    const all=this.ax.windows(),windows=frontOnly?all.slice(0,1):all,rules=this.appearance().ignoredApps;
    return windows.filter(window=>!ignoresApplication(rules,window.bundleId,'capture-candidates'));
  }
  async startScrollCapture(){
    this.scrollRequested=true;
    try{const result=await this.efficiency.start('area');if('error' in result)this.scrollRequested=false;return result;}
    catch(error){this.scrollRequested=false;throw error;}
  }
  private keepFrame(frame:NativeFrame,rect?:CaptureRect){this.ownedFrames.add(frame.id);const id=randomUUID();this.pixelSources.set(id,{frame,rect});return id;}
  private importFrame(image:NativeImage,bounds?:CaptureRect){const size=image.getSize(),frame=this.native.createFrame({...size,data:image.toBitmap(),...(bounds?{logicalX:bounds.x,logicalY:bounds.y,logicalWidth:bounds.width,logicalHeight:bounds.height}:{})});this.ownedFrames.add(frame.id);return frame;}
  syncRegionPreferences(){this.regionsStore.save();}
  async preferencesChanged(){this.configureNativeAppearance();this.syncRegionPreferences();await this.history.prune();await this.pins.saveWorkspace(this.settings().pinWorkspace);}
  async actCaptureHistory(id:string,action:'edit'|'pin'|'copy'|'delete'){
    if(typeof id!=='string'||!['edit','pin','copy','delete'].includes(action))throw Error('无效的历史操作');
    if(action==='delete'){await this.history.delete(id);return;}
    const document=await this.history.load(id);
    if(action==='copy'){this.after();await copyImage(document.image);}
    else if(action==='pin')await this.pins.put(document);
    else{await this.openImage(document.source,'clipboard',document,undefined,'history:'+id);this.historyId=id;}
  }
  regionConfiguration(){
    const displays=screen.getAllDisplays().map(d=>({...bindDisplay(d),label:d.label||`${d.bounds.width} × ${d.bounds.height}`}));
    const presets=this.settings().regionPresets;
    const presetDisplayIds=Object.fromEntries(Object.entries(this.regionsStore.placements)
      .filter(([id,area])=>presets.some(p=>p.id===id)&&displays.some(d=>sameCaptureDisplay(area.display,d)))
      .map(([id,area])=>[id,area.display.id]));
    return {presets,displays,presetDisplayIds};
  }
  saveRegionPreset(p:RegionPreset){validateRegionPreset(p);const presets=this.settings().regionPresets.filter(v=>v.id!==p.id);if(presets.length>=100)throw Error('最多保存 100 个区域预设');this.savePreferences({...this.settings(),regionPresets:[...presets,{...p,name:p.name.trim()}]});}
  deleteRegionPreset(id:string){this.savePreferences({...this.settings(),regionPresets:this.settings().regionPresets.filter(p=>p.id!==id)});delete this.regionsStore.placements[id];this.regionsStore.save();}
  private clearRegion(){
    const s=this.state,frame=this.screenFrame;if(!s?.editableRegion||!frame)throw Error('当前图片不能重新选区');this.assertCaptureDisplay();
    this.hideEditor();this.ocr.reset();this.image=null;this.imageTask=null;this.imageLoader=null;this.initialRegionPng=null;this.automaticReady=null;this.automaticGeneration++;this.handoff=null;
    for(const id of new Set([s.imageFrame,s.backdropFrame]))if(id)this.dropSource(id);
    this.pendingCopy=false;
    Object.assign(s,{phase:'selecting',backdropFrame:undefined,checkpoint:undefined,copyIntent:undefined,outputError:undefined,outputStatus:undefined,editableRegion:undefined,annotations:undefined,width:this.bounds.width,height:this.bounds.height,pixelWidth:frame.width,pixelHeight:frame.height,selection:null,imageFrame:undefined,placement:undefined,mode:s.captureKind==='rect'?'rect':'area'});
    this.targetSwitchDisplayId=null;
    this.publish();this.native.show({frameId:frame.id,session:s.id,mode:s.mode!,windows:[],candidates:[],displayId:this.displayId??undefined,allowDisplaySwitch:this.canSwitchDisplay()});
  }
  private canSwitchDisplay(){return this.displayFrames.size>1||this.pendingDisplayCaptures.size>0;}
  private prefetchOtherDisplays(displays:Electron.Display[],context:{epoch:number;sessionId:string;includeCursor:boolean;exclude:number[]}){
    for(const other of displays){
      let task!:Promise<{display:Electron.Display;frame:NativeFrame}|null>;
      task=(async()=>{
        try{
          const frame=await this.native.capture({displayId:other.id,bounds:other.bounds,includeCursor:context.includeCursor,exclude:context.exclude});
          const s=this.state;
          if(this.disposed||this.suspended||context.epoch!==this.epoch||s?.id!==context.sessionId||(s.phase!=='selecting'&&s.phase!=='result')){
            this.native.release(frame.id);
            return null;
          }
          const entry={display:other,frame};
          this.ownedFrames.add(frame.id);
          this.displayFrames.set(other.id,entry);
          return entry;
        }catch(error){
          console.warn('[capture] background display capture failed',other.id,(error as Error).message);
          return null;
        }finally{
          if(this.pendingDisplayCaptures.get(other.id)===task)this.pendingDisplayCaptures.delete(other.id);
        }
      })();
      this.pendingDisplayCaptures.set(other.id,task);
    }
  }
  private wantsEditorWindow(){return Object.values(this.preferences.actions).some(action=>action.show);}
  private preloadBackdrop(s:ScreenshotState,frame:NativeFrame){
    const actions=this.preferences.actions;
    const showInline=s.mode==='rect'?actions.rect.show:(actions.area.show||actions.rect.show);
    if(!showInline||this.state!==s||s.phase!=='selecting')return;
    if(!s.backdropFrame)s.backdropFrame=this.keepFrame(frame);
    const epoch=this.epoch;
    void this.prepareWindow().then(win=>{
      if(this.disposed||this.epoch!==epoch||this.state!==s||s.phase!=='selecting'||s.mode==='window'||this.screenFrame!==frame||win.isDestroyed())return;
      if(this.native.snapshot().visible)this.prepareOverlay(win,true);
      win.webContents.send('screenshot:changed',this.editorState());
    }).catch(error=>console.warn('[memory] editor preparation',error.message));
  }
  private applyDisplaySwitch(s:ScreenshotState,entry:{display:Electron.Display;frame:NativeFrame}){
    this.hideEditor();
    this.detection.stop();
    if(s.backdropFrame){this.dropSource(s.backdropFrame);s.backdropFrame=undefined;}
    this.captureDisplay=bindDisplay(entry.display);
    this.displayId=entry.display.id;
    this.bounds=entry.display.bounds;
    this.screenFrame=entry.frame;
    const {candidates,windows}=this.detection.begin(s.mode==='rect'?[]:this.candidateWindows(),s.mode!=='rect');
    Object.assign(s,{width:this.bounds.width,height:this.bounds.height,pixelWidth:entry.frame.width,pixelHeight:entry.frame.height,candidates,windows});
    this.native.show({frameId:entry.frame.id,session:s.id,mode:s.mode!,windows,candidates,displayId:entry.display.id,allowDisplaySwitch:this.canSwitchDisplay()});
  }
  private switchDisplay(displayId:number){
    const s=this.state;
    if(!s||s.phase!=='selecting')return;
    this.targetSwitchDisplayId=displayId;
    if(displayId===this.displayId)return;
    const entry=this.displayFrames.get(displayId);
    if(entry){this.applyDisplaySwitch(s,entry);return;}
    const pending=this.pendingDisplayCaptures.get(displayId);
    if(!pending)return;
    const epoch=this.epoch;
    void pending.then(resolved=>{
      if(!resolved||this.disposed||epoch!==this.epoch||this.state!==s||s.phase!=='selecting')return;
      if(this.targetSwitchDisplayId!==displayId||this.displayId===displayId)return;
      if(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id!==displayId)return;
      this.applyDisplaySwitch(s,this.displayFrames.get(displayId)??resolved);
    });
  }
  private refreshPixelReferences(){
    const s=this.state;if(!s)return;
    const replacements=new Map<string,string>();
    for(const key of ['imageFrame','backdropFrame'] as const){const id=s[key];if(!id)continue;
      const source=this.pixelSources.get(id);if(!source)continue;
      if(!replacements.has(id))replacements.set(id,this.keepFrame(source.frame,source.rect));
      s[key]=replacements.get(id);
    }
    for(const id of replacements.keys())this.dropSource(id);
  }
  private async select(r:CaptureRect,remember=true){
    if(!r||![r.x,r.y,r.width,r.height].every(Number.isFinite))throw Error('无效的选区');
    const s=this.state,frame=this.screenFrame;if(s?.phase!=='selecting'||!frame)return;
    const rect=clip(r,{x:0,y:0,width:s.width,height:s.height});if(!rect)return;
    this.assertCaptureDisplay();const display=this.captureDisplay!,pixels=regionPixels(rect,this.bounds,frame),epoch=this.epoch;
    this.selectedAt=performance.now();
    const handoff=async()=>{
      if(this.state!==s||epoch!==this.epoch)return;
      const win=await this.prepareWindow();if(!this.claimWindow(win,s,epoch))return;
      if(s.captureKind==='rect'||s.captureKind==='area')s.backdropFrame??=this.keepFrame(frame);
      if(s.captureKind==='rect'||s.captureKind==='area')s.editableRegion={display,sourceSize:{width:frame.width,height:frame.height},initialCrop:{...pixels},currentCrop:{...pixels},ratio:this.customRequest?.ratio??null};
      this.edit(null,regionPoints(pixels,this.bounds,frame),frame,pixels);
    };
    this.handoff=handoff;await handoff();
    if(remember&&this.state===s)this.efficiency.rememberSuccessfulArea({display,rect,kind:s.captureKind==='rect'?'rect':'area'});
  }
  private nativeEvent(event:NativeCaptureEvent){
    if(this.recording.nativeEvent(event))return;
    if(this.state?.id!==event.session)return;
    const s=this.state;
    if(event.type==='copy'){if(this.scrollRequested||this.scrollPreparing||this.scroll||s.phase==='scrolling'||s.phase==='review')return;this.pendingCopy=true;if(s.phase==='result'&&this.presented){this.pendingCopy=false;s.copyIntent=(s.copyIntent??0)+1;this.publish();}return;}
    if(event.type==='last'){const area=this.efficiency.rememberedArea;if(area&&this.captureDisplay&&sameCaptureDisplay(area.display,this.captureDisplay))void this.select(area.rect).catch(error=>this.native.update({session:s.id,message:error.message}));else this.native.update({session:s.id,message:'上次区域不在当前显示器，请重新选择'});return;}
    if(event.type==='shown'){
      if(!this.timing.nativeReady){this.timing.nativeReady=performance.now()-this.startedAt;console.info('[capture-timing]',JSON.stringify(this.timing));}
      // Native selection is already interactive. Preload the editor backdrop in a later main-loop turn.
      setImmediate(()=>{
        if(this.state!==s||s.phase!=='selecting')return;
        if(this.screenFrame&&s.mode!=='window')this.preloadBackdrop(s,this.screenFrame);
        else if(this.wantsEditorWindow())void this.prepareWindow().catch(error=>console.warn('[memory] editor preparation',error.message));
      });
      void this.detection.start(this.screenFrame).catch(error=>console.warn('[capture-detection]',error));return;
    }
    if(event.type==='hover'){this.detection.hover(event.x!,event.y!);return;}
    if(event.type==='display'&&typeof event.displayId==='number'){this.switchDisplay(event.displayId);return;}
    if(event.type==='mode'){
      s.mode=event.mode;
      if(s.mode==='window'){if(!this.presented)this.hideEditor();return;}
      if(this.screenFrame)this.preloadBackdrop(s,this.screenFrame);
      void this.detection.start(this.screenFrame).catch(error=>console.warn('[capture-detection]',error));return;
    }
    if(event.type==='cancel'){this.cancel();return;}
    const operation=async()=>{
      if(event.type==='retry'){this.hideEditor();this.refreshPixelReferences();if(this.handoff){await this.handoff();}else this.native.update({session:s.id,resume:true});return;}
      if(event.type==='select'){if(this.scrollRequested)await this.startScroll(event.rect!);else{s.captureKind=event.kind;await this.select(event.rect!);}}
      else if(event.type==='screen'){s.captureKind='screen';await this.select({x:0,y:0,width:s.width,height:s.height},false);}
      else if(event.type==='window')await this.captureWindow(event.id!,event.shadow===true);
      else if(event.type==='scroll')await this.startScroll(event.rect!);
    };
    void operation().catch(error=>{if(this.state===s)this.native.update({session:s.id,message:(error as Error).message});});
  }
  /** Keep the entire control window outside the capture, so the selected region has no overlay to intercept input. */
  private scrollControlBounds(r:CaptureRect):CaptureRect {
    const b=this.bounds,h=144,w=Math.min(700,b.width),gap=8;
    const x=Math.round(Math.max(0,Math.min(b.width-w,r.x+(r.width-w)/2)));
    if(r.y>=h+gap)return {x:b.x+x,y:b.y+Math.round(r.y-h-gap),width:w,height:h};
    if(b.height-r.y-r.height>=h+gap)return {x:b.x+x,y:b.y+Math.ceil(r.y+r.height+gap),width:w,height:h};
    if(r.x>=w+gap)return {x:b.x+Math.floor(r.x-w-gap),y:b.y+Math.max(0,Math.min(b.height-h,Math.round(r.y))),width:w,height:h};
    if(b.width-r.x-r.width>=w+gap)return {x:b.x+Math.ceil(r.x+r.width+gap),y:b.y+Math.max(0,Math.min(b.height-h,Math.round(r.y))),width:w,height:h};
    throw Error('请缩小选区，在上方或下方留出 152 像素放置控制条；控制条不会进入截图。');
  }
  private async startScroll(r:CaptureRect){
    const s=this.state,frame=this.screenFrame;
    if(!s||!['selecting','result'].includes(s.phase)||!frame||this.scroll||this.scrollPreparing)throw Error('请先选择滚动区域');
    if(!r||![r.x,r.y,r.width,r.height].every(Number.isFinite))throw Error('无效的滚动选区');
    const rect=clip(r,{x:0,y:0,width:this.bounds.width,height:this.bounds.height});
    if(!rect||rect.width<64||rect.height<96)throw Error('滚动选区至少需要 64 × 96 点');
    const pixels=regionPixels(rect,this.bounds,frame);
    if(pixels.width*pixels.height>20_000_000)throw Error('选区超过 2000 万像素，请缩小选区');
    const controls=this.scrollControlBounds(rect),displayId=this.displayId!,epoch=this.epoch,binding=this.captureDisplay!;
    this.assertCaptureDisplay();this.scrollPreparing=true;
    let candidate:ScrollSession|null=null,committed=false;
    try{
      const win=await this.prepareWindow();if(!this.claimWindow(win,s,epoch))return;
      const unchanged=()=>screen.getAllDisplays().some(d=>sameCaptureDisplay(binding,bindDisplay(d)));
      const session=new ScrollSession(async()=>{
        if(!unchanged())throw Error('屏幕配置已变化');
        const f=await this.native.capture({displayId,bounds:{x:this.bounds.x+rect.x,y:this.bounds.y+rect.y,width:rect.width,height:rect.height},includeCursor:this.settings().includeCursor,exclude:excludedCaptureWindows(this.native)});
        try{
          if(epoch!==this.epoch||this.state!==s)throw Error('滚动截图会话已取消');
          if(!unchanged())throw Error('屏幕配置已变化');
          const data=await this.native.pixels(f.id,{format:'bgra'});
          if(data.width!==pixels.width||data.height!==pixels.height)throw Error('屏幕像素尺寸已变化');
          return {...data,data:new Uint8Array(data.data)};
        }finally{this.native.release(f.id);}
      },()=>{
        if(!committed||this.scroll!==session||this.state!==s||s.phase!=='scrolling')return;
        const m=session.metadata;s.scroll={status:session.status==='running'?'running':'paused',width:m.width||pixels.width,height:m.height,segments:m.segments,seams:m.seams,direction:m.direction,segmentSizes:m.segmentSizes,reversedTrimmed:m.reversedTrimmed,message:session.message};this.publish();
      },()=>{if(committed&&this.scroll===session)void this.finishScroll(session.message).catch(error=>this.scrollError(error));},this.preferences.scrollMaxHeight);
      candidate=session;await session.start();
      // start resolves after tick even when tick caught a capture/worker failure.
      if(session.metadata.segments<1||!session.metadata.width||!session.metadata.height||session.status==='paused')throw Error(session.message||'首帧采集失败');
      if(epoch!==this.epoch||this.state!==s||!unchanged())throw Error('截图会话或显示器已变化');
      await session.pause();
      if(epoch!==this.epoch||this.state!==s||!unchanged())throw Error('截图会话或显示器已变化');
      this.hideEditor();this.native.hide();this.detection.stop();this.ocr.reset();this.image=null;this.imageTask=null;this.imageLoader=null;this.initialRegionPng=null;this.automaticReady=null;this.automaticGeneration++;
      this.scroll=session;committed=true;this.scrollRequested=false;this.pendingCopy=false;
      const m=session.metadata;
      Object.assign(s,{captureKind:'scroll',editableRegion:undefined,annotations:undefined,pixelScale:{x:frame.width/this.bounds.width,y:frame.height/this.bounds.height},phase:'scrolling',placement:undefined,candidates:[],windows:[],selection:null,scroll:{status:'paused',width:m.width,height:m.height,segments:m.segments,seams:m.seams,direction:m.direction,segmentSizes:m.segmentSizes,reversedTrimmed:m.reversedTrimmed,message:session.message}});
      setWindowPresence(win,false);win.setMinimumSize(0,0);win.setResizable(false);win.setMovable(false);win.setAlwaysOnTop(true,'screen-saver');win.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true});win.setFocusable(false);win.setBounds(controls);win.setBackgroundColor('#141413');this.publish();win.showInactive();
      for(const id of new Set([s.imageFrame,s.backdropFrame]))if(id)this.dropSource(id);s.imageFrame=undefined;s.backdropFrame=undefined;s.imageCrop=undefined;
      for(const entry of this.displayFrames.values()){this.native.release(entry.frame.id);this.ownedFrames.delete(entry.frame.id);}
      this.displayFrames.clear();this.pendingDisplayCaptures.clear();this.targetSwitchDisplayId=null;
      this.native.release(frame.id);this.ownedFrames.delete(frame.id);this.screenFrame=null;
      this.publish();
      if(session.metadata.status==='limit')void this.finishScroll('已达到尺寸上限，结果已保留').catch(error=>this.scrollError(error));else session.resume();
    }finally{if(!committed)candidate?.dispose();this.scrollPreparing=false;}
  }
  private scrollError(error:unknown){
    if(this.state?.scroll){this.state.scroll.message=(error as Error).message;this.state.scroll.status='paused';this.publish();}
  }
  private setScrollPreview(reply:ScrollReply,message:string){
    if(!reply.data||!reply.width||!reply.height)throw Error('尚无已匹配画面，可继续采集或取消');
    const image=nativeImage.createFromBitmap(Buffer.from(reply.data),{width:reply.width,height:reply.height,scaleFactor:1});
    if(image.isEmpty())throw Error('滚动图片合成失败，已匹配结果仍保留');
    this.image=image;
    const s=this.state!;
    if(s.imageFrame)this.dropSource(s.imageFrame);
    const imageFrame=this.keepFrame(this.importFrame(image));
    Object.assign(s,{phase:'review',imageFrame,backdropFrame:undefined,scroll:{status:'review',width:reply.width,height:reply.height,segments:reply.segments,seams:reply.seams,direction:reply.direction,segmentSizes:reply.segmentSizes,reversedTrimmed:reply.reversedTrimmed,message}});
    this.publish();
  }
  private async finishScroll(message='已结束采集。检查接缝后进入编辑；可撤回末段。'){
    const session=this.scroll,s=this.state;if(!session||s?.phase!=='scrolling'||this.scrollFinishing)return;
    this.scrollFinishing=true;
    try{
      const reply=await session.finish();if(this.scroll!==session||this.state!==s)return;
      this.setScrollPreview(reply,message);
      const win=this.win!;this.hideEditor();win.setFocusable(true);win.setResizable(true);win.setMovable(true);win.setHasShadow(true);win.setMinimumSize(760,500);
      setWindowPresence(win,true);
      const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      win.setBounds(area);win.setBackgroundColor('#E9E6DD');win.setAlwaysOnTop(true,'floating');win.show();app.focus({steal:true});win.focus();
    }catch(error){if(this.scroll===session){session.status='paused';this.scrollError(error);}throw error;}
    finally{if(this.scroll===session)this.scrollFinishing=false;}
  }
  private async scrollAction(action:ScrollCaptureAction){
    const type=typeof action==='string'?action:action?.type;
    if(type==='cancel'){this.cancel(true);return;}
    const session=this.scroll,s=this.state;if(!session||!s?.scroll)throw Error('滚动截图已结束');
    if(this.scrollFinishing||this.scrollEditing)throw Error('正在处理滚动结果');
    if(type==='pause'&&s.phase==='scrolling'){await session.pause();return;}
    if(type==='resume'&&s.phase==='scrolling'){session.resume();return;}
    if(type==='finish'&&s.phase==='scrolling'){await this.finishScroll();return;}
    if(typeof action==='object'&&action.type==='direction'&&s.phase==='scrolling'){await session.setDirection(action.direction);return;}
    if((type==='undo'||typeof action==='object'&&(action?.type==='remove-segment'||action?.type==='adjust-seam'))&&s.phase==='review'){
      this.scrollFinishing=true;
      try{const reply=typeof action==='object'&&action.type==='remove-segment'?await session.removeSegment(action.index):typeof action==='object'&&action.type==='adjust-seam'?await session.adjustSeam(action.index,action.delta):await session.undo();if(this.scroll===session&&this.state===s)this.setScrollPreview(reply,'已更新拼接结果，请重新检查接缝。');}
      finally{if(this.scroll===session)this.scrollFinishing=false;}return;
    }
    if(type==='edit'&&s.phase==='review'&&this.image){
      this.scrollEditing=true;
      try{
        const size=this.image.getSize();session.dispose();this.scroll=null;this.editRevision=0;this.ocr.reset();
        Object.assign(s,{phase:'result',editId:randomUUID(),backdropFrame:undefined,placement:undefined,width:size.width,height:size.height,pixelWidth:size.width,pixelHeight:size.height,selection:{x:0,y:0,...size},scroll:undefined,presentation:'window',saveFormat:this.preferences.format});this.completeResult();
      }finally{this.scrollEditing=false;}return;
    }
    throw Error('当前状态不支持此滚动操作');
  }
  private async captureWindow(id:number,shadow:boolean){
    const s=this.state;if(s?.phase!=='selecting'||this.grabbing)return;
    const target=s.windows?.find(w=>w.id===id);if(!target)throw Error('窗口已关闭，请重新选择');
    this.grabbing=true;this.selectedAt=performance.now();const epoch=this.epoch;
    let retained:NativeFrame|null=null;
    const handoff=async()=>{
      const captureTask=retained?Promise.resolve(retained):this.native.capture({displayId:this.displayId!,bounds:this.bounds,windowId:id,shadow:shadow||this.preferences.shadow,includeCursor:this.settings().includeCursor,exclude:[]});
      if(this.wantsEditorWindow())void this.prepareWindow().catch(error=>console.warn('[memory] editor preparation',error.message));
      const frame=await captureTask;
      if(epoch!==this.epoch||this.state!==s){if(!retained)this.native.release(frame.id);return;}
      retained=frame;this.ownedFrames.add(frame.id);this.timing.capture=frame.captureMs;this.timing.nativeQueue=frame.queueMs;this.timing.nativeCompletion=frame.completionMs;this.timing.nativeWork=frame.workMs;
      const win=await this.prepareWindow();if(!this.claimWindow(win,s,epoch))return;
      s.captureKind=s.captureKind==='front'?'front':'window';
      const placement={...frame.bounds,x:frame.bounds.x-this.bounds.x,y:frame.bounds.y-this.bounds.y};
      if(this.preferences.background==='solid'){
        const data=await this.native.pixels(frame.id,{format:'bgra'});if(epoch!==this.epoch||this.state!==s)return;
        const image=nativeImage.createFromBitmap(Buffer.from(data.data.buffer,data.data.byteOffset,data.data.byteLength),{width:data.width,height:data.height});
        this.edit(flattenBackground(image,this.preferences.backgroundColor),placement);
      }else this.edit(null,placement,frame);
    };
    this.handoff=handoff;try{await handoff();}finally{if(epoch===this.epoch)this.grabbing=false;}
  }
  /** Record source geometry before choosing how to present the result. */
  private edit(image:NativeImage|null,placement:CaptureRect,source?:NativeFrame,sourceRect?:CaptureRect){
    const s=this.state!;this.image=image;this.imageTask=null;
    this.imageLoader=source?async()=>{
      const pixels=await this.native.pixels(source.id,{format:'bgra',rect:sourceRect});
      return nativeImage.createFromBitmap(Buffer.from(pixels.data.buffer,pixels.data.byteOffset,pixels.data.byteLength),{width:pixels.width,height:pixels.height});
    }:null;
    const size=image?image.getSize():{width:sourceRect?.width??source!.width,height:sourceRect?.height??source!.height};this.detection.stop();this.ocr.reset();this.editRevision=0;
    const inline=s.captureKind==='rect'||s.captureKind==='area';
    const fullSource=!!source&&(!sourceRect||(sourceRect.x===0&&sourceRect.y===0&&sourceRect.width===source.width&&sourceRect.height===source.height));
    const reuseBackdrop=Boolean(s.backdropFrame&&source&&this.pixelSources.get(s.backdropFrame)?.frame===source&&(inline||fullSource));
    if(s.backdropFrame&&!reuseBackdrop)this.dropSource(s.backdropFrame);
    Object.assign(s,{editId:randomUUID(),imageFrame:reuseBackdrop?s.backdropFrame!:this.keepFrame(source??this.importFrame(image!),sourceRect),imageCrop:inline?sourceRect:undefined,width:size.width,height:size.height,pixelWidth:size.width,pixelHeight:size.height,pixelScale:{x:size.width/placement.width,y:size.height/placement.height},saveFormat:this.preferences.format,candidates:[],windows:[],selection:{x:0,y:0,...size},placement:inline?placement:undefined,backdropFrame:inline&&reuseBackdrop?s.backdropFrame:undefined,presentation:inline?'inline':'window',phase:'result'});
    this.completeResult();
  }
  // The cached window can already be mapped before a result claims it.
  private hideEditor(){
    this.presented=false;
    const win=this.cachedWindow;
    if(!win||win.isDestroyed())return;
    win.hide();
    win.setOpacity(1);
  }
  private prepareOverlay(win:BrowserWindow,covered:boolean){
    const current=win.getBounds(),bounds=this.bounds;
    const move=current.x!==bounds.x||current.y!==bounds.y||current.width!==bounds.width||current.height!==bounds.height;
    win.webContents.setBackgroundThrottling(false);
    if(win.isVisible()){
      if(covered&&!this.presented&&!move)return;
      this.hideEditor();
    }
    this.presented=false;
    setWindowPresence(win,false);
    this.native.setInlinePresentation(win.getNativeWindowHandle(),true);
    win.setResizable(false);win.setMovable(false);win.setMinimumSize(0,0);win.setFocusable(true);win.setHasShadow(false);win.setBackgroundColor('#242320');
    // The picker stays one level above the editor until its first frame is ready.
    // Electron's default workspace change briefly hides application windows and the Dock.
    win.setAlwaysOnTop(true,'screen-saver',-1);
    win.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true,skipTransformProcessType:true});
    if(move)win.setBounds(bounds);
    // Map on the target display before the renderer waits for its first two paints.
    win.setOpacity(covered?1:0);
    win.showInactive();
  }
  private configureOverlay(){
    this.prepareOverlay(this.win!,Boolean(this.native.snapshot().visible));
  }
  private configureResult(){
    const win=this.win!,s=this.state!;
    if(s.presentation==='inline'){this.configureOverlay();return;}
    this.hideEditor();
    this.native.setInlinePresentation(win.getNativeWindowHandle(),false);
    setWindowPresence(win,true);
    const display=screen.getAllDisplays().find(d=>d.id===this.displayId)??screen.getDisplayNearestPoint(screen.getCursorScreenPoint()),area=display.workArea;
    const width=Math.min(area.width,Math.max(760,Math.min(1100,s.width/(s.pixelScale?.x||1)+120))),height=Math.min(area.height,Math.max(500,Math.min(850,s.height/(s.pixelScale?.y||1)+200)));
    win.setAlwaysOnTop(true,'floating');win.setVisibleOnAllWorkspaces(false);win.setFocusable(true);win.setHasShadow(true);win.setResizable(true);win.setMovable(true);win.setMinimumSize(Math.min(760,area.width),Math.min(500,area.height));win.setBackgroundColor('#E9E6DD');win.setTitle('Lasso 图片编辑');
    win.setBounds({x:Math.round(area.x+(area.width-width)/2),y:Math.round(area.y+(area.height-height)/2),width:Math.round(width),height:Math.round(height)});
  }
  private completeResult(){
    const s=this.state;if(!s||!s.captureKind||this.completedEdit===s.editId)return;
    this.completedEdit=s.editId;
    const preferences=structuredClone(this.preferences),actions={...preferences.actions[s.captureKind]},pixelScale=s.pixelScale?{...s.pixelScale}:undefined,editId=s.editId;
    const shouldOutput=!this.automaticStarted&&(actions.copy||actions.save);
    this.initialRegionPng=null;
    const generation=++this.automaticGeneration;
    const current=()=>this.state===s&&s.phase==='result'&&s.editId===editId&&this.automaticGeneration===generation;
    const execute=()=>{
      if(!current())return;
      const original=shouldOutput||preferences.history.enabled?this.originalImage():null;
      original?.catch(()=>{});
      const regionPng=s.editableRegion&&original&&preferences.history.enabled ? original.then(encodeHistoryPng) : null;
      this.initialRegionPng=regionPng;
      regionPng?.catch(()=>{if(this.initialRegionPng===regionPng)this.initialRegionPng=null;});
      if(original&&preferences.history.enabled){
        const meta={id:s.id,captureKind:s.captureKind};
        void this.history.add(original.then(image=>({...imageDocument(image),pixelScale})),meta,regionPng??undefined).catch(error=>this.notice('截图历史保存失败：'+(error as Error).message));
      }
      if(!original||!shouldOutput)return;
      void original.then(image=>{
        // Preparing or retrying the editor must not consume the one automatic output.
        if(!current()||this.automaticStarted)return;
        this.automaticStarted=true;
        return this.automaticResult(s,image,preferences,actions,pixelScale,editId);
      }).catch(error=>{if(current()){s.outputError=(error as Error).message;this.publish();}else this.notice((error as Error).message);});
    };
    if(actions.show){this.configureResult();this.automaticReady=execute;this.publish();}
    else{this.hideEditor();execute();}
  }
  private async originalImage(){
    if(this.image)return this.image;
    if(!this.imageLoader)throw Error('原始截图已释放');
    const loader=this.imageLoader;this.imageTask??=loader();const image=await this.imageTask;
    // A history write may finish after the editor closes. Only cache into its original session.
    if(this.imageLoader===loader)this.image=image;return image;
  }
  private async automaticResult(s:ScreenshotState,image:NativeImage,preferences:ScreenshotSettings,actions:{show:boolean;copy:boolean;save:boolean},pixelScale:{x:number;y:number}|undefined,editId:string){
    if(this.state!==s)return;
    const success:string[]=[],errors:string[]=[],mode=preferences.exportContentMode;
    const output=contentImage(image,mode,pixelScale),encoding={...preferences,resizeTo1x:mode==='display'?false:preferences.resizeTo1x};
    let saved:string|undefined;
    const save=async()=>saved??=await saveAutomaticScreenshot(encodeScreenshot(output,encoding,preferences.format,pixelScale),preferences.directory,preferences.format,preferences.fileNameTemplate,{app:this.sourceApp,...output.getSize()});
    if(actions.save){try{const path=await save();success.push('已保存到 '+path);}catch(error){errors.push('保存失败：'+(error as Error).message);}}
    if(actions.copy){try{if(preferences.copyMode==='image')await copyImage(decorateScreenshot(output,preferences));else{const path=await save();if(preferences.copyMode==='file')await copyFile(path);else await copyPath(path);}success.push('已复制');}catch(error){errors.push('复制失败：'+(error as Error).message);}}
    if(actions.save&&saved){try{await runAfterSaveAction(saved,preferences.afterSaveAction);}catch(error){errors.push('保存后操作失败：'+(error as Error).message);}}
    if(this.state!==s||s.editId!==editId||s.phase!=='result'){if(errors.length)this.notice([...success,...errors].join('；'));return;}
    s.outputStatus=success.join('；');s.outputError=errors.join('；');
    if(errors.length){if(!actions.show){s.presentation='window';s.editableRegion=undefined;s.placement=undefined;s.backdropFrame=undefined;s.imageCrop=undefined;s.imageFrame=this.keepFrame(this.importFrame(image));this.configureResult();}this.publish();}
    else if(!actions.show){this.notice(success.join('；'));this.cancel();}
    else this.publish();
  }
  async openImage(image:NativeImage,origin:'clipboard'|'pin'='clipboard',document?:PinnedDocument,pinId?:string,inputId?:string,context?:{file:LocalImageSource}){
    if(this.disposed)throw Error('截图功能已关闭');
    const key=pinId?'pin:'+pinId:inputId?'image:'+inputId:context?'file:'+context.file.dev+':'+context.file.ino:null;
    if(this.active){this.focus();if(key&&key===this.editorKey)return;throw Error('请先完成或关闭当前图片编辑');}
    const size=image.getSize();if(image.isEmpty()||size.width*size.height>40_000_000)throw Error('图片为空或尺寸过大');
    this.busy=true;const epoch=++this.epoch;
    try{
      this.preferences=structuredClone(this.settings());this.sourceApp='';this.startedAt=performance.now();this.selectedAt=0;this.timing={};this.restoreWindow=this.before();this.editorKey=key;this.localSource=context?.file??null;this.image=image;
      const display=screen.getDisplayNearestPoint(screen.getCursorScreenPoint());this.bounds=display.bounds;this.displayId=display.id;
      this.editRevision=0;this.state={presentation:'window',pixelScale:document?.pixelScale,saveFormat:this.preferences.format,id:randomUUID(),editId:randomUUID(),imageFrame:this.keepFrame(this.importFrame(image)),width:size.width,height:size.height,pixelWidth:size.width,pixelHeight:size.height,candidates:[],phase:'result',selection:{x:0,y:0,...size},origin,pinId,annotations:document?.annotations};
      const state=this.state,win=await this.prepareWindow();if(!this.claimWindow(win,state,epoch))return;
      this.configureResult();this.publish();
    }catch(error){if(epoch===this.epoch)this.cancel();throw error;}finally{this.busy=false;}
  }
  private assertVersion(id:string,revision:number){
    if(!this.state?.selection||this.state.phase!=='result'||id!==this.state.editId)throw Error('截图编辑会话已结束');
    if(!Number.isSafeInteger(revision)||revision<0||revision<this.editRevision)throw Error('图片已变化，请重试');
  }
  private acceptVersion(id:string,revision:number){this.assertVersion(id,revision);this.editRevision=revision;}
  private assertCrop(frame:CaptureFrame){
    this.assertVersion(frame?.id,frame?.revision);
    const s=this.state!;
    return validCrop(frame.crop,s.editableRegion?.sourceSize??pixelRect(s.selection!,s.width,s.height,s.pixelWidth,s.pixelHeight),s.editableRegion?2:1);
  }
  private frameImage(frame:CaptureFrame){
    this.assertCrop(frame);
    decodeFrameImage(frame);
    this.acceptVersion(frame.id,frame.revision);
  }
  private async frameDocument(frame:CaptureFrame,image:NativeImage):Promise<PinnedDocument>{
    const s=this.state!,context=s.editableRegion;
    if(context&&this.screenFrame){
      const snapshot=validateAnnotations(frame.annotations,{getSize:()=>context.sourceSize},frame.crop);
      const data=await this.native.pixels(this.screenFrame.id,{format:'bgra',rect:frame.crop});
      const annotations=normalizeRegionAnnotations(snapshot,frame.crop);
      if(snapshot.cropPolygons)annotations.cropPolygons=snapshot.cropPolygons.map(polygon=>polygon.map(point=>({x:point.x-frame.crop.x,y:point.y-frame.crop.y})));
      return {source:nativeImage.createFromBitmap(Buffer.from(data.data),{width:data.width,height:data.height}),image,annotations,pixelScale:{x:context.sourceSize.width/context.display.bounds.width,y:context.sourceSize.height/context.display.bounds.height}};
    }
    const source=await this.originalImage();
    return {source,image,annotations:validateAnnotations(frame.annotations,source,frame.crop),pixelScale:s.pixelScale};
  }
  private historyOcrSnippet(id:string,revision:number,crop:CaptureRect,privacy:CaptureRect[]=[]){
    const ocr=this.historyOCR;
    if(ocr?.id!==id||ocr.revision!==revision)return '';
    return ocr.lines.filter(l=>!privacy.some(r=>l.x+crop.x<r.x+r.width&&l.x+crop.x+l.width>r.x&&l.y+crop.y<r.y+r.height&&l.y+crop.y+l.height>r.y)).map(l=>l.text).join('\n');
  }
  private async exportFrame(frame:CaptureFrame,action:ExportAction,format:ScreenshotOutputFormat,contentMode?:ScreenshotExportContentMode,presetId?:string){
    if(this.exporting)throw Error('正在输出图片');
    const preferences=this.preferences,mode=exportMode(action,format,contentMode??preferences.exportContentMode);
    const crop=this.assertCrop(frame),id=frame.id;this.acceptVersion(id,frame.revision);this.exporting=true;
    let pinnedId:string|undefined;
    try{
      const directCopy=action==='copy'&&preferences.copyMode==='image'&&mode==='result'&&!preferences.cornerRadius&&!preferences.borderWidth;
      if(directCopy&&(frame.useInitialRegion||frame.png&&!frame.pixels)){
        const s=this.state!,saveHistory=this.settings().history.enabled&&frame.annotations;
        let png:Buffer,document:Promise<PinnedDocument>|undefined;
        if(frame.useInitialRegion){
          const region=s.editableRegion;
          if(!region)throw Error('截图原始选区已失效');
          const snapshot=validateAnnotations(frame.annotations,{getSize:()=>region.sourceSize},crop);
          if(!isInitialRegion(snapshot,region.initialCrop))throw Error('选区或标注已变化，请重新复制');
          const image=await this.originalImage();
          png=await (this.initialRegionPng??encodeHistoryPng(image));
          if(saveHistory)document=Promise.resolve({source:image,image,pixelScale:s.pixelScale,annotations:normalizeRegionAnnotations(snapshot,crop)});
        }else{
          const flattened=decodeFrameImage(frame);
          const bytes=frame.png!;
          png=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
          if(saveHistory){
            document=this.frameDocument(frame,flattened);
            void document.catch(()=>{}); // The write below may fail before history takes ownership.
          }
        }
        this.acceptVersion(id,frame.revision);
        await copyPng(png);
        if(this.state?.editId!==id)return;
        if(document){
          void this.history.add(document,{id:this.historyId??s.id,captureKind:s.captureKind??'image',ocrSnippet:this.historyOcrSnippet(id,frame.revision,crop,frame.annotations?.privacy)},png)
            .catch(error=>this.notice('截图历史保存失败：'+(error as Error).message));
        }
        this.cancel();
        return;
      }
      const flattened=decodeFrameImage(frame);
      const result=action==='pin'||frame.annotations?await this.frameDocument(frame,flattened):undefined;
      this.acceptVersion(id,frame.revision);
      let image:NativeImage;
      if(mode==='original'){
        if(this.state?.editableRegion&&this.screenFrame){const data=await this.native.pixels(this.screenFrame.id,{format:'bgra',rect:crop});image=nativeImage.createFromBitmap(Buffer.from(data.data),{width:data.width,height:data.height});}
        else image=(await this.originalImage()).crop(crop);
      }else image=contentImage(result?.image??flattened,mode,this.state?.pixelScale);
      this.acceptVersion(id,frame.revision);
      if(action==='send-peer'||action==='pin-peer'){
        if(!this.external.sendImage)throw Error('局域网同步未启用');
        await this.external.sendImage(image.toPNG(),action==='pin-peer',presetId);
      }
      else if(action==='image')await this.receive(image,typeof presetId==='string'&&presetId?presetId:undefined);
      else if(action==='pin'){
        if(this.state?.pinId&&!this.pins.contains(this.state.pinId)){
          this.state.pinId=undefined;this.editorKey=null;this.publish();
          throw Error('原贴图已关闭，当前编辑已保留；点击「贴图」可重新创建。');
        }
        this.acceptVersion(id,frame.revision);
        pinnedId=await this.pins.put(result!,this.state?.pinId);
      }
      else if(!await deliverImage(image,action,{preferences,format,mode,pixelScale:this.state?.pixelScale,owner:this.win!,app:this.sourceApp,localSource:this.localSource,confirm:()=>this.acceptVersion(id,frame.revision)}))return;
      if(result&&this.state?.editId===id){
        const s=this.state;
        void this.history.add(result,{id:this.historyId??s.id,captureKind:s.captureKind??'image',ocrSnippet:this.historyOcrSnippet(id,frame.revision,crop,frame.annotations?.privacy)}).catch(error=>this.notice('截图历史保存失败：'+(error as Error).message));
      }
      if(this.state?.editId===id)this.cancel();
      if(pinnedId)this.pins.focus(pinnedId);
    }finally{this.exporting=false;}
  }
  private async action(a:string){
    if(a==='retry'){
      this.hideEditor();this.refreshPixelReferences();
      if(this.handoff){await this.handoff();return;}
      if(!this.state)return;
      this.state.editId=randomUUID();
      if(this.automaticReady)this.completeResult();
      else{
        if(this.state.presentation==='inline')this.configureOverlay();
        this.publish();
      }
      return;
    }
    if(a==='cancel'){this.cancel(this.state?.origin==='clipboard');return;}
    if(!this.state)throw Error('截图已结束');
    if(a==='screen'){if(this.state.phase==='selecting'){this.state.captureKind='screen';await this.select({x:0,y:0,width:this.state.width,height:this.state.height},false);}return;}
    if(a==='reselect'){const mode=this.state?.mode==='rect'?'rect':'area';this.cancel();try{await this.start(mode);}catch(error){dialog.showErrorBox('重新截图未能启动',(error as Error).message);}return;}
    if(a==='start-recording'){const c=this.state?.editableRegion;const rect=c?regionPoints(c.currentCrop,c.display.bounds,c.sourceSize):undefined;this.cancel();await this.external.onStartRecording?.(rect);return;}
    throw Error('不支持的截图操作');
  }
  private dropSource(id:string){const source=this.pixelSources.get(id);this.pixelSources.delete(id);if(source&&!Array.from(this.pixelSources.values()).some(value=>value.frame.id===source.frame.id)&&this.screenFrame?.id!==source.frame.id&&!Array.from(this.displayFrames.values()).some(entry=>entry.frame.id===source.frame.id)){this.native.release(source.frame.id);this.ownedFrames.delete(source.frame.id);}}
  private release(restore=false){this.historyId=undefined;this.historyOCR=undefined;this.scrollRequested=false;this.sourceApp='';this.pendingCopy=false;this.customRequest=undefined;const restoreWindow=restore&&this.restoreWindow;this.restoreWindow=false;this.checkpointReply?.(null);this.checkpointReply=null;if(this.suspended){void rm(this.suspended.directory,{recursive:true,force:true});this.suspended=null;}this.hideEditor();this.native.hide();this.handoff=null;this.grabbing=false;this.imageTask=null;this.imageLoader=null;this.initialRegionPng=null;for(const id of this.ownedFrames)this.native.release(id);this.ownedFrames.clear();this.displayFrames.clear();this.pendingDisplayCaptures.clear();this.targetSwitchDisplayId=null;this.pixelSources.clear();this.screenFrame=null;this.automaticReady=null;this.automaticGeneration++;this.completedEdit=null;this.scroll?.dispose();this.scroll=null;this.scrollFinishing=false;this.scrollEditing=false;this.epoch++;this.detection.release();this.ocr.reset();this.state=null;this.image=null;this.editorKey=null;this.localSource=null;this.captureDisplay=null;this.displayId=null;this.win=null;if(this.cachedWindow&&!this.cachedWindow.isDestroyed()){setWindowPresence(this.cachedWindow,false);this.cachedWindow.webContents.send('screenshot:changed',null);}this.updateIdle();this.after(restoreWindow);}
  cancel(restore=false){this.release(restore);}
  dispose(){this.recording.dispose();this.disposed=true;this.idle.dispose();this.destroyIdle.dispose();app.off('did-resign-active',this.appVisibility);app.off('did-become-active',this.appVisibility);powerMonitor.removeListener('resume',this.systemResume);powerMonitor.removeListener('unlock-screen',this.systemResume);this.efficiency.dispose();this.cancel();this.cachedWindow?.destroy();this.pins.dispose();screen.removeListener('display-added',this.displayAdded);screen.removeListener('display-removed',this.displayRemoved);screen.removeListener('display-metrics-changed',this.displayMetrics);for(const name of ['screenshot:region','screenshot:last-region','screenshot:clear-region','screenshot:start-scroll','screenshot:save-region-preset','screenshot:checkpoint','screenshot:save-annotation-memory','screenshot:pixels','screenshot:state','screenshot:action','screenshot:export','screenshot:scroll-action'])ipcMain.removeHandler(name);for(const name of ['screenshot:load-error','screenshot:ready'])ipcMain.removeAllListeners(name);this.stopEditorServices();}
}
