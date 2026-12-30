import { contextBridge, ipcRenderer } from 'electron';
import type { ScreenshotAPI, ScreenshotState } from '../shared/capture';
import { on } from './bridge';
const api: ScreenshotAPI = {
  onSuspend: callback => {
    const listener = (_event: Electron.IpcRendererEvent, editId: string) => {
      void ipcRenderer.invoke('screenshot:checkpoint', editId, callback()).catch(()=>{});
    };
    ipcRenderer.on('screenshot:suspend', listener);
    return () => ipcRenderer.removeListener('screenshot:suspend', listener);
  },
  updateRegion:r=>ipcRenderer.invoke('screenshot:region',r),
  lastRegion:()=>ipcRenderer.invoke('screenshot:last-region'),
  clearRegion:()=>ipcRenderer.invoke('screenshot:clear-region'),
  startScroll:crop=>ipcRenderer.invoke('screenshot:start-scroll',crop),
  saveRegionPreset:p=>ipcRenderer.invoke('screenshot:save-region-preset',p),
  selectRegion:(editId,crop)=>ipcRenderer.send('screenshot:select-region',editId,crop),
  ready:(id,editId)=>ipcRenderer.send('screenshot:ready',id,editId),
  state:()=>ipcRenderer.invoke('screenshot:state'),
  onState:callback=>on<ScreenshotState|null>('screenshot:changed',callback),
  requestPixels:request=>{
    const ticket=crypto.randomUUID();
    void ipcRenderer.invoke('screenshot:pixels',request).then(frame=>{
      const bytes=frame.data as Uint8Array;
      const data=bytes.byteOffset===0&&bytes.byteLength===bytes.buffer.byteLength?bytes.buffer:bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
      window.postMessage({source:'lasso-pixels',ticket,width:frame.width,height:frame.height,data},'*',[data as ArrayBuffer]);
    }).catch(error=>window.postMessage({source:'lasso-pixels',ticket,error:(error as Error).message},'*'));
    return ticket;
  },
  loadError:id=>ipcRenderer.send('screenshot:load-error',id),
  action:a=>ipcRenderer.invoke('screenshot:action',a),
  scrollAction:action=>ipcRenderer.invoke('screenshot:scroll-action',action),
  recognize:frame=>ipcRenderer.invoke('screenshot:recognize',frame),
  analyze:request=>ipcRenderer.invoke('screenshot:analyze',request),
  visionLanguage:()=>ipcRenderer.invoke('screenshot:vision-language'),
  previewFormula:request=>ipcRenderer.invoke('screenshot:preview-formula',request),
  openURL:request=>ipcRenderer.invoke('screenshot:open-url',request),
  exportTable:rows=>ipcRenderer.invoke('screenshot:export-table',rows),
  pinFormula:latex=>ipcRenderer.invoke('screenshot:pin-formula',latex),
  invalidateOCR:request=>ipcRenderer.send('screenshot:invalidate-ocr',request),
  export:(frame,action,format,contentMode,presetId)=>ipcRenderer.invoke('screenshot:export',frame,action,format,contentMode,presetId),
  saveAnnotationMemory:memory=>ipcRenderer.invoke('screenshot:save-annotation-memory',memory),
  copyText:request=>ipcRenderer.invoke('screenshot:copy-text',request),
  sendText:request=>ipcRenderer.invoke('screenshot:send-text',request),
  fastText:(id,revision,text,rect)=>ipcRenderer.invoke('screenshot:fast-text',id,revision,text,rect),
  noteText:(id,revision,text)=>ipcRenderer.invoke('screenshot:note-text',id,revision,text)
};
contextBridge.exposeInMainWorld('screenshot',api);
