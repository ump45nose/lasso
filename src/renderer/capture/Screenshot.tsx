import { useEffect, useState } from 'react';
import type { ScreenshotAPI, ScreenshotState } from '../../shared/capture';
import { ScrollControls, ScrollReview } from './ScrollCapture';
import { captureCanvas, clearCapturePixels, retainCapturePixels } from './pixels';
import { WindowsSelection } from './WindowsSelection';
import './capture.css';
type EditorView=typeof import('./Editor')['Editor'];
declare global { interface Window { screenshot: ScreenshotAPI } }
let editorModule:EditorView|null=null;
let editorFailed=false;
let editorTask:Promise<EditorView>|null=null;
function loadEditor():Promise<EditorView>{
  if(editorModule)return Promise.resolve(editorModule);
  if(!editorTask){
    editorFailed=false;
    editorTask=import('./Editor').then(
      module=>{editorModule=module.Editor;return module.Editor;},
      error=>{editorTask=null;editorFailed=true;throw error;}
    );
  }
  return editorTask;
}
// Start loading the editor chunk as soon as this surface evaluates, while keeping load-error reporting intact.
void loadEditor().catch(()=>{});
/** macOS selects in AppKit. Windows selects against a frozen display in this renderer. */
export function Screenshot(){
  const [state,setState]=useState<ScreenshotState|null>(null);
  const [Editor,setEditor]=useState<EditorView|null>(()=>editorModule),[loadError,setLoadError]=useState(()=>editorFailed);
  useEffect(()=>{
    let current=true,received=false;
    const update=(next:ScreenshotState|null)=>{
      if(!next)clearCapturePixels();
      else {
        retainCapturePixels(next);
        if(next.phase==='selecting'&&next.backdropFrame)void captureCanvas(next,next.backdropFrame).catch(()=>{});
      }
      setState(next);
    };
    const off=window.screenshot.onState(next=>{received=true;update(next);});
    void window.screenshot.state().then(initial=>{if(current&&!received)update(initial);});
    return()=>{current=false;off();clearCapturePixels();};
  },[]);
  useEffect(()=>{
    if(Editor)return;let current=true;setLoadError(false);
    void loadEditor().then(view=>{if(current)setEditor(()=>view);},()=>{if(current)setLoadError(true);});
    return()=>{current=false;};
  },[Editor,state?.editId]);
  useEffect(()=>{if(loadError&&state)window.screenshot.loadError(state.editId);},[loadError,state?.editId]);
  if(!state)return null;
  if(state.windowsRect&&state.phase==='selecting')return <WindowsSelection state={state}/>;
  if(state.phase==='scrolling')return <ScrollControls state={state}/>;
  if(state.phase==='review')return <ScrollReview state={state}/>;
  if(state.phase==='result'&&state.selection&&Editor)return <Editor key={state.editId} state={state}/>;
  return null;
}
