import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, ChevronDown, CircleAlert, Copy, ExternalLink, FileText, Image as ImageIcon, Lock, LockOpen, Pencil, Pin, Plus, RotateCcw, Search, Trash2, X } from '../icons';
import { appendExcerpt, type EdgeNotesState, type IslandAPI, type NotesResizeEdge } from '../../shared/contracts';
import { useAppearance } from '../fonts';
import { dropdown, ease, fade, pop, spring, useSurfaceReveal } from '../motion';
import { countNoteImages, insertNoteImages, isImageFile, NoteEditor, type NoteImageAction, type NoteImageRef } from './NoteEditor';
import type { EditorView } from '@codemirror/view';
import { shortcutLabel } from '../targets';
import './island.css';

declare global {
  interface Window {
    island: IslandAPI;
  }
}

const SCRATCHPAD = 'Scratchpad.md';
// Only HTML with real document structure becomes Markdown. Code copied from editors arrives as styled
// spans, and converting it would escape characters such as `_` and `*`.
const RICH_HTML_RE = /<(?:h[1-6]|strong|b|em|i|ul|ol|li|table|blockquote|a|del|s|pre|code)\b/i;

function pasteHtmlAsMarkdown(plain: string, html: string): Promise<string> {
  return RICH_HTML_RE.test(html) ? window.island.htmlToMarkdown(plain, html) : Promise.resolve(plain);
}
const RESIZE_EDGES: readonly NotesResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
function formatShortDate(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function EdgeNotes() {
  const [state, setState] = useState<EdgeNotesState | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [draftCopied, setDraftCopied] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ file: string; scope: 'header' | 'menu' } | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [lightbox, setLightbox] = useState<NoteImageRef | null>(null);
  const [lightboxCopied, setLightboxCopied] = useState(false);
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const activeFileRef = useRef(SCRATCHPAD);
  const switchingToRef = useRef<string | null>(null);
  const fileRequestRef = useRef(0);
  const scratchpadRevision = useRef(0);
  const pendingRef = useRef<{ file: string; content: string } | null>(null);
  const savesRef = useRef<{ file: string; content: string; done: ReturnType<IslandAPI['saveNote']> }[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragDepthRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<EditorView | null>(null);
  const winRef = useRef<HTMLElement | null>(null);
  const resizingRef = useRef(false);

  useAppearance(state?.fonts);
  const { controls } = useSurfaceReveal(winRef, { active: state?.open });

  const showNotice = useCallback((message: string) => {
    setImageNotice(message);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setImageNotice(null), 3200);
  }, []);

  const flushSave = useCallback(async function savePending(): Promise<boolean> {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (pendingRef.current) {
      const { file, content } = pendingRef.current;
      const existing = savesRef.current.find(save => save.file === file && save.content === content);
      const revision = file === SCRATCHPAD ? scratchpadRevision.current : undefined;
      const done = existing?.done ?? window.island.saveNote(file, content, revision);
      if (!existing) savesRef.current.push({ file, content, done });
      setSaving(true);
      setSaveError(null);
      try {
        if (await done === 'stale' && revision === scratchpadRevision.current) {
          throw Error('便签有新摘录，草稿已保留，请重试保存');
        }
      } catch (error) {
        setSaving(false);
        // Electron prefixes rejected invokes with the channel name; keep only the reason main reported.
        setSaveError((error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
        return false;
      } finally {
        savesRef.current = savesRef.current.filter(save => save.done !== done);
      }
      const pending = pendingRef.current;
      if (pending && (pending.file !== file || pending.content !== content)) return savePending();
      if (pending?.file === file && pending.content === content) pendingRef.current = null;
      setSaving(false);
    }
    return true;
  }, []);

  useEffect(() => {
    document.documentElement.classList.add('isl-html');
    document.body.classList.add('isl-body');
    const sync = (next: EdgeNotesState) => {
      const nextFile = next.activeFile;
      const nextContent = next.content;
      const currentFile = nextFile === activeFileRef.current;
      const previousRevision = scratchpadRevision.current;
      scratchpadRevision.current = next.scratchpadRevision;
      const pending = pendingRef.current;
      const unsaved = next.unsavedFiles?.includes(nextFile) ?? false;
      const savedIndex = savesRef.current.findIndex(save => save.file === nextFile && save.content === nextContent);
      const ownSave = savedIndex >= 0 && !unsaved;
      if (ownSave) savesRef.current.splice(savedIndex, 1);
      if (pending?.file === SCRATCHPAD && next.appendedExcerpt && next.scratchpadRevision > previousRevision) {
        pending.content = appendExcerpt(pending.content, next.appendedExcerpt);
        if (currentFile && nextFile === SCRATCHPAD) setDraft(pending.content);
      }
      if (ownSave && pending?.file === nextFile && pending.content === nextContent) {
        pendingRef.current = null;
        setSaving(false);
        setSaveError(null);
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      } else if (currentFile && pending?.file === nextFile && !unsaved && !savesRef.current.length && (!next.open || !timerRef.current)) {
        void flushSave();
      }
      if (switchingToRef.current && nextFile !== switchingToRef.current) return;
      if (switchingToRef.current === nextFile) switchingToRef.current = null;
      activeFileRef.current = nextFile;
      setState(next);
      if (!pendingRef.current || pendingRef.current.file !== nextFile) setDraft(nextContent);
      if (unsaved && !pendingRef.current) {
        pendingRef.current = { file: nextFile, content: nextContent };
        setSaveError(next.activeSaveError ?? '草稿尚未保存');
      }
    };
    const stop = window.island.onNotesState(sync);
    void window.island.getNotesState().then(initial => {
      activeFileRef.current = initial.activeFile;
      scratchpadRevision.current = initial.scratchpadRevision;
      setState(initial);
      setDraft(initial.content);
      if (initial.unsavedFiles?.includes(initial.activeFile)) {
        pendingRef.current = { file: initial.activeFile, content: initial.content };
        setSaveError(initial.activeSaveError ?? '草稿尚未保存');
      }
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') void flushSave();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      void flushSave();
      stop();
    };
  }, [flushSave]);

  useEffect(() => {
    const openNewPicker = async () => {
      if (!await flushSave()) return;
      setLightbox(null);
      setPickerOpen(true);
      setTimeout(() => searchInputRef.current?.focus(), 20);
    };
    const stopNew = window.island.onNotesNew(() => {
      void openNewPicker();
    });
    const onKeyDown = async (event: KeyboardEvent) => {
      if (event.key === 'Escape' && lightbox) {
        event.preventDefault();
        setLightbox(null);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w') {
        event.preventDefault();
        if (!await flushSave()) return;
        setLightbox(null);
        setPickerOpen(false);
        window.island.setNotesOpen(false);
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        await openNewPicker();
      } else if (event.key === 'Escape' && renaming) {
        event.preventDefault();
        setRenaming(null);
      } else if (event.key === 'Escape' && pickerOpen) {
        event.preventDefault();
        setPickerOpen(false);
        setConfirmDelete(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      stopNew();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen, lightbox, renaming, flushSave]);

  const handlePasteImage = useCallback(
    async (file: { bytes: Uint8Array; name?: string; mimeType?: string } | null) => {
      try {
        if (file) return await window.island.saveNoteImage(file);
        return await window.island.pasteNoteClipboardImage();
      } catch (error) {
        showNotice(error instanceof Error ? error.message : '粘贴图片失败');
        return null;
      }
    },
    [showNotice]
  );

  const handleImageAction = useCallback(
    (action: NoteImageAction, image: NoteImageRef) => {
      if (action === 'preview') {
        setLightboxCopied(false);
        setLightbox(image);
        return;
      }
      if (action === 'copy') {
        void window.island.copyNoteImage(image.canonicalSrc).then(result => {
          if (result.error) showNotice(result.error);
        });
        return;
      }
      if (action === 'pin') {
        void window.island.openNoteImage(image.canonicalSrc, 'pin').then(result => {
          if (result.error) showNotice(result.error);
        });
      }
    },
    [showNotice]
  );

  const handleDropFiles = useCallback(
    async (event: React.DragEvent<HTMLDivElement>) => {
      dragDepthRef.current = 0;
      setDragActive(false);
      const files = Array.from(event.dataTransfer?.files ?? []).filter(isImageFile);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();

      const view = editorRef.current;
      const dropPos = view?.posAtCoords({ x: event.clientX, y: event.clientY });
      const fallback = view?.state.selection.main;
      const insertFrom = dropPos ?? fallback?.from ?? 0;
      const insertTo = dropPos ?? fallback?.to ?? insertFrom;

      const savedPaths: string[] = [];
      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const saved = await window.island.saveNoteImage({ bytes, name: file.name, mimeType: file.type });
          if (saved?.relativePath) savedPaths.push(saved.relativePath);
        } catch (error) {
          showNotice(error instanceof Error ? error.message : `保存 ${file.name} 失败`);
        }
      }
      if (savedPaths.length && editorRef.current) {
        insertNoteImages(editorRef.current, insertFrom, insertTo, savedPaths);
        editorRef.current.focus();
      }
    },
    [showNotice]
  );

  if (!state) return null;
  const activeFile = state.activeFile;
  const q = query.trim().toLowerCase();
  const otherNotes = state.notes.filter(n => n.fileName !== SCRATCHPAD && (!q || n.fileName.toLowerCase().includes(q)));
  const showScratchpad = !q || SCRATCHPAD.toLowerCase().includes(q) || '随手记'.includes(q);
  const lineCount = draft ? draft.split('\n').length : 1;
  const imageCount = countNoteImages(draft);
  const hotkeyLabel = state.shortcut ? shortcutLabel(state.shortcut) : '';

  function applyNote(next: EdgeNotesState) {
    activeFileRef.current = next.activeFile;
    scratchpadRevision.current = next.scratchpadRevision;
    setState(next);
    setDraft(next.content);
    if (next.unsavedFiles?.includes(next.activeFile)) {
      pendingRef.current = { file: next.activeFile, content: next.content };
      setSaveError('草稿尚未保存，请重试');
      setSaving(false);
    } else if (!pendingRef.current) {
      setSaveError(null);
      setSaving(false);
    }
  }

  function onEdit(nextContent: string) {
    setDraft(nextContent);
    pendingRef.current = { file: activeFileRef.current, content: nextContent };
    setSaving(true);
    setSaveError(null);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flushSave, 400);
  }

  async function pickNote(fileName: string) {
    const request = ++fileRequestRef.current;
    if (!await flushSave()) return;
    if (request !== fileRequestRef.current) return;
    switchingToRef.current = fileName;
    activeFileRef.current = fileName;
    const found = state?.notes.find(n => n.fileName === fileName);
    if (found && state) applyNote({ ...state, activeFile: fileName, content: found.content });
    setConfirmDelete(null);
    setLightbox(null);
    setPickerOpen(false);
    setQuery('');
    const next = await window.island.selectNote(fileName);
    if (request !== fileRequestRef.current) return;
    switchingToRef.current = null;
    if (next) applyNote(next);
  }

  async function handleCreateNote(customTitle?: string) {
    const request = ++fileRequestRef.current;
    if (!await flushSave()) return;
    if (request !== fileRequestRef.current) return;
    const title = (customTitle ?? query).trim();
    setQuery('');
    setLightbox(null);
    setPickerOpen(false);
    await window.island.createNote(title || undefined);
    const next = await window.island.getNotesState();
    if (request === fileRequestRef.current) {
      applyNote(next);
      setTimeout(() => editorRef.current?.focus(), 20);
    }
  }

  async function onDelete(event: React.MouseEvent, fileName: string) {
    event.stopPropagation();
    if (confirmDelete !== fileName) {
      setConfirmDelete(fileName);
      setRenaming(null);
      return;
    }
    const request = ++fileRequestRef.current;
    if (!await flushSave()) return;
    if (request !== fileRequestRef.current) return;
    setConfirmDelete(null);
    const next = await window.island.deleteNote(fileName);
    if (next && request === fileRequestRef.current) applyNote(next);
  }

  function startRename(fileName: string, scope: 'header' | 'menu', event?: React.MouseEvent) {
    event?.stopPropagation();
    if (fileName === SCRATCHPAD) return;
    setConfirmDelete(null);
    if (scope === 'header') setPickerOpen(false);
    setRenaming({ file: fileName, scope });
    setRenameDraft(fileName.replace(/\.md$/i, ''));
    setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 20);
  }

  function cancelRename(event?: React.MouseEvent) {
    event?.stopPropagation();
    setRenaming(null);
  }

  async function commitRename(event?: React.MouseEvent | React.FormEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (!renaming) return;
    const target = renaming.file;
    const nextTitle = renameDraft.trim();
    if (!nextTitle) {
      showNotice('请输入新的笔记名称');
      renameInputRef.current?.focus();
      return;
    }
    const request = ++fileRequestRef.current;
    if (!await flushSave()) return;
    if (request !== fileRequestRef.current) return;
    const res = await window.island.renameNote(target, nextTitle);
    if (request !== fileRequestRef.current) return;
    if (res.error) {
      showNotice(res.error);
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
      return;
    }
    setRenaming(null);
    if (res.state) applyNote(res.state);
  }

  function onResizePointerDown(edge: NotesResizeEdge, event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    resizingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    window.island.startNotesResize(edge);
  }

  function onResizePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (!resizingRef.current) return;
    event.preventDefault();
    window.island.moveNotesResize();
  }

  function onResizePointerEnd(event: React.PointerEvent<HTMLDivElement>) {
    if (!resizingRef.current) return;
    resizingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    window.island.endNotesResize();
  }

  return (
    <div className="en-stage" onClick={() => pickerOpen && setPickerOpen(false)}>
      {RESIZE_EDGES.map(edge => (
        <div
          key={edge}
          className={`en-resize en-resize-${edge}`}
          aria-hidden="true"
          onPointerDown={event => onResizePointerDown(edge, event)}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerEnd}
          onPointerCancel={onResizePointerEnd}
          onLostPointerCapture={onResizePointerEnd}
        />
      ))}
      <motion.section
        ref={winRef}
        className={'en-win sk-draw' + (!state.focused ? ' blurred' : '')}
        aria-label="浮动便签"
        animate={controls}
      >
        <header className="en-wbar">
          <div className="en-picker-wrap" onClick={e => e.stopPropagation()}>
            {renaming?.scope === 'header' && renaming.file === activeFile ? (
              <form className="en-head-rename" onSubmit={e => void commitRename(e)}>
                <input
                  ref={renameInputRef}
                  type="text"
                  aria-label="重命名当前笔记"
                  value={renameDraft}
                  onChange={e => setRenameDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      setRenaming(null);
                    }
                  }}
                />
                <button type="submit" className="en-mi-act" aria-label="确认重命名" title="确认重命名 (Enter)">
                  <Check size={13} />
                </button>
                <button type="button" className="en-mi-act" aria-label="取消重命名" title="取消 (Esc)" onClick={cancelRename}>
                  <X size={13} />
                </button>
              </form>
            ) : (
              <button
                type="button"
                className={'en-switch sk-wiggle' + (pickerOpen ? ' open' : '')}
                aria-label="切换或搜索笔记"
                aria-expanded={pickerOpen}
                onClick={() => {
                  setPickerOpen(o => !o);
                  setConfirmDelete(null);
                  setRenaming(null);
                  setTimeout(() => searchInputRef.current?.focus(), 20);
                }}
              >
                <FileText size={15} />
                <span className="trunc">{activeFile}</span>
                <ChevronDown size={13} className="en-caret" />
              </button>
            )}

            <AnimatePresence>
              {pickerOpen && (
                <motion.div
                  key="en-menu"
                  className="en-menu"
                  role="menu"
                  aria-label="本地笔记列表"
                  style={{ transformOrigin: 'top left' }}
                  {...dropdown()}
                >
                  <label className="en-menu-search">
                    <Search size={14} />
                    <input
                      ref={searchInputRef}
                      type="search"
                      aria-label="搜索或新建笔记"
                      placeholder="搜索或新建笔记"
                      value={query}
                      onChange={e => setQuery(e.target.value)}
                      onKeyDown={e => {
                        if (e.key !== 'Enter') return;
                        if (query.trim() && otherNotes.length === 0 && !showScratchpad) {
                          e.preventDefault();
                          void handleCreateNote(query);
                        } else if (showScratchpad && otherNotes.length === 0) {
                          e.preventDefault();
                          void pickNote(SCRATCHPAD);
                        } else if (!showScratchpad && otherNotes.length > 0) {
                          e.preventDefault();
                          void pickNote(otherNotes[0].fileName);
                        }
                      }}
                    />
                  </label>

                  <div className="en-menu-list">
                    {showScratchpad && (
                      <div
                        role="menuitem"
                        tabIndex={0}
                        className={'en-mi' + (activeFile === SCRATCHPAD ? ' active' : '')}
                        onClick={() => void pickNote(SCRATCHPAD)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void pickNote(SCRATCHPAD);
                          }
                        }}
                      >
                        <Pin size={14} className="en-mi-ic" />
                        <span className="trunc">{SCRATCHPAD}</span>
                        <span className="en-mi-sub">随手记</span>
                        {activeFile === SCRATCHPAD && <Check size={14} className="en-mi-r clay" />}
                      </div>
                    )}

                    {otherNotes.map(note => {
                      const selected = activeFile === note.fileName;
                      const armed = confirmDelete === note.fileName;
                      const isRenaming = renaming?.scope === 'menu' && renaming.file === note.fileName;
                      if (isRenaming) {
                        return (
                          <form
                            key={note.fileName}
                            className="en-mi-edit"
                            onClick={e => e.stopPropagation()}
                            onSubmit={e => void commitRename(e)}
                          >
                            <FileText size={14} className="en-mi-ic" />
                            <input
                              ref={renameInputRef}
                              type="text"
                              aria-label={`重命名 ${note.fileName}`}
                              value={renameDraft}
                              onChange={e => setRenameDraft(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setRenaming(null);
                                }
                              }}
                            />
                            <button type="submit" className="en-mi-act" aria-label="确认重命名" title="确认重命名 (Enter)">
                              <Check size={13} />
                            </button>
                            <button type="button" className="en-mi-act" aria-label="取消重命名" title="取消 (Esc)" onClick={cancelRename}>
                              <X size={13} />
                            </button>
                          </form>
                        );
                      }
                      return (
                        <div
                          key={note.fileName}
                          role="menuitem"
                          tabIndex={0}
                          className={'en-mi' + (selected ? ' active' : '') + (armed ? ' armed' : '')}
                          onClick={() => void pickNote(note.fileName)}
                          onKeyDown={e => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              void pickNote(note.fileName);
                            }
                          }}
                        >
                          <FileText size={14} className="en-mi-ic" />
                          <span className="trunc grow">{note.fileName}</span>
                          {!armed && note.updatedAt && <span className="en-mi-date mono">{formatShortDate(note.updatedAt)}</span>}
                          <span className="en-mi-acts" onClick={e => e.stopPropagation()}>
                            {!armed && (
                              <button
                                type="button"
                                className="en-mi-act"
                                aria-label={`重命名 ${note.fileName}`}
                                title="重命名"
                                onClick={e => startRename(note.fileName, 'menu', e)}
                              >
                                <Pencil size={12} />
                              </button>
                            )}
                            <button
                              type="button"
                              className={'en-mi-del' + (armed ? ' armed' : '')}
                              aria-label={armed ? `确认删除 ${note.fileName}` : `删除 ${note.fileName}`}
                              onClick={e => void onDelete(e, note.fileName)}
                            >
                              <Trash2 size={13} />
                              {armed && <span>确认删除？</span>}
                            </button>
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  <div className="en-msep" />
                  <button type="button" className="en-mi" onClick={() => void handleCreateNote()}>
                    <Plus size={14} className="en-mi-ic" />
                    <span>{query.trim() ? `新建「${query.trim()}」` : '新建笔记'}</span>
                    <kbd className="en-kbd en-mi-r">⌘N</kbd>
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {activeFile !== SCRATCHPAD && renaming?.scope !== 'header' && (
            <button
              type="button"
              className="en-ib"
              aria-label="重命名当前笔记"
              title="重命名当前笔记"
              onClick={e => startRename(activeFile, 'header', e)}
            >
              <Pencil size={13} />
            </button>
          )}

          <span className="grow" />

          <button
            type="button"
            className="en-ib"
            aria-label="新建笔记"
            title="新建笔记 ⌘N"
            onClick={() => void handleCreateNote('')}
          >
            <Plus size={15} />
          </button>

          <button
            type="button"
            className="en-ib"
            aria-label="钉为桌面贴图"
            title="钉为桌面贴图"
            onClick={() => {
              void flushSave();
              void window.island.pinNoteToDesktop(activeFile);
            }}
          >
            <Pin size={14} />
          </button>

          <button
            type="button"
            className={'en-ib' + (state.pinnedOnTop ? ' on' : '')}
            aria-label={state.pinnedOnTop ? '取消置顶' : '置顶'}
            aria-pressed={state.pinnedOnTop}
            title={state.pinnedOnTop ? '已置顶' : '置顶'}
            onClick={() => void window.island.setNotesPinned(!state.pinnedOnTop).then(next => next && setState(next))}
          >
            {state.pinnedOnTop ? <Lock size={14} /> : <LockOpen size={14} />}
          </button>

          <button
            type="button"
            className="en-ib"
            aria-label="关闭便签"
            onClick={() => {
              void flushSave();
              setLightbox(null);
              setPickerOpen(false);
              window.island.setNotesOpen(false);
            }}
          >
            <X size={15} />
          </button>
        </header>

        <div
          className="en-body"
          onDragEnter={event => {
            if (!event.dataTransfer?.types.includes('Files')) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setDragActive(true);
          }}
          onDragOver={event => {
            if (!event.dataTransfer?.types.includes('Files')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={event => {
            if (!event.dataTransfer?.types.includes('Files')) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragActive(false);
          }}
          onDrop={event => void handleDropFiles(event)}
        >
          <motion.div
            key={activeFile}
            className="en-editor-pane"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.16, ease } }}
          >
            <NoteEditor
              value={draft}
              onChange={onEdit}
              onBlur={() => void flushSave()}
              editorRef={editorRef}
              onPasteHtml={pasteHtmlAsMarkdown}
              enableImagePreview
              onPasteImage={handlePasteImage}
              onImageAction={handleImageAction}
            />
          </motion.div>

          <AnimatePresence>
            {dragActive && (
              <motion.div key="drop" className="en-drop-overlay" aria-live="polite" {...fade}>
                <motion.div className="en-drop-pill" {...pop}>
                  <ImageIcon size={16} />
                  <span>松开以插入图片</span>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>

          <AnimatePresence>
            {imageNotice && (
              <motion.div
                key={imageNotice}
                className="en-notice"
                role="status"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0, transition: spring }}
                exit={{ opacity: 0, y: 6, transition: { duration: 0.12, ease: 'easeIn' } }}
              >
                <span className="trunc">{imageNotice}</span>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <AnimatePresence initial={false}>
          {saveError && (
            <motion.div key="save-error" className="en-save-error" role="alert" {...fade}>
              <CircleAlert size={14} />
              <div className="en-save-error-body">
                <strong>没写进磁盘，草稿还在这里</strong>
                <span>
                  写入 <span className="mono">{activeFile}</span> 失败：{saveError.replace(/，?草稿已保留$/, '')}。可以继续写，处理后点重试；也可以先复制草稿。
                </span>
                <div className="en-save-error-acts">
                  <button type="button" className="l-btn primary small" aria-label="重试保存便签" disabled={saving} onClick={() => void flushSave()}>
                    <RotateCcw size={13} />
                    {saving ? '保存中…' : '重试保存'}
                  </button>
                  <button
                    type="button"
                    className="l-btn small"
                    onClick={() =>
                      void window.island.copyNoteDraft(draft).then(
                        () => {
                          setDraftCopied(Array.from(draft).length);
                          setTimeout(() => setDraftCopied(null), 1800);
                        },
                        error => showNotice(error instanceof Error ? error.message : String(error))
                      )
                    }
                  >
                    {draftCopied !== null ? <Check size={13} /> : <Copy size={13} />}
                    {draftCopied !== null ? `已复制 ${draftCopied} 字` : '复制草稿'}
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <footer className="en-foot">
          <span className="mono">
            {draft.length} 字 · {lineCount} 行{imageCount > 0 ? ` · ${imageCount} 图` : ''}
          </span>
          <span className={'en-saved' + (saveError ? ' failed' : saving ? ' saving' : '')} title={saveError ?? undefined} role="status">
            {!saving && !saveError && <Check size={12} />}
            <span>{saveError ? '保存失败' : saving ? '保存中…' : '已保存'}</span>
          </span>
          <span className="grow" />
          <span className="en-foot-path mono trunc" title={`${state.notesDir}/${activeFile}`}>
            ~/Documents/LassoNotes/{activeFile}
          </span>
          {hotkeyLabel && <kbd className="en-kbd">{hotkeyLabel}</kbd>}
        </footer>

        <AnimatePresence>
          {lightbox && (
            <motion.div
              key="lightbox"
              className="en-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label="图片大图预览"
              onClick={() => setLightbox(null)}
              {...fade}
            >
              <motion.div
                className="en-lightbox-bar"
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0, transition: { duration: 0.18, ease } }}
                exit={{ opacity: 0, y: -6, transition: { duration: 0.1 } }}
                onClick={event => event.stopPropagation()}
              >
                <span className="en-lightbox-name trunc">{lightbox.alt || lightbox.label}</span>
                <span className="grow" />
                <button
                  type="button"
                  className="en-lightbox-btn sk-wiggle"
                  aria-label="复制图片"
                  title="复制图片"
                  onClick={() => {
                    void window.island.copyNoteImage(lightbox.canonicalSrc).then(result => {
                      if (result.error) {
                        showNotice(result.error);
                      } else {
                        setLightboxCopied(true);
                        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                        copyTimerRef.current = setTimeout(() => setLightboxCopied(false), 1500);
                      }
                    });
                  }}
                >
                  {lightboxCopied ? <Check size={14} /> : <Copy size={14} />}
                  <span>{lightboxCopied ? '已复制' : '复制'}</span>
                </button>
                <button
                  type="button"
                  className="en-lightbox-btn sk-wiggle"
                  aria-label="钉为桌面贴图"
                  title="钉为桌面贴图"
                  onClick={() => {
                    void window.island.openNoteImage(lightbox.canonicalSrc, 'pin').then(result => {
                      if (result.error) showNotice(result.error);
                    });
                  }}
                >
                  <Pin size={14} />
                  <span>贴图</span>
                </button>
                <button
                  type="button"
                  className="en-lightbox-btn sk-wiggle"
                  aria-label="用系统预览打开"
                  title="用系统预览打开"
                  onClick={() => {
                    void window.island.openNoteImage(lightbox.canonicalSrc, 'open').then(result => {
                      if (result.error) showNotice(result.error);
                    });
                  }}
                >
                  <ExternalLink size={14} />
                  <span>原图</span>
                </button>
                <button
                  type="button"
                  className="en-lightbox-close"
                  aria-label="关闭大图预览"
                  title="关闭 (Esc)"
                  onClick={() => setLightbox(null)}
                >
                  <X size={15} />
                </button>
              </motion.div>
              <div className="en-lightbox-stage">
                <motion.img
                  src={lightbox.displaySrc}
                  alt={lightbox.alt || lightbox.label}
                  initial={{ opacity: 0, scale: 0.94 }}
                  animate={{ opacity: 1, scale: 1, transition: spring }}
                  exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.1 } }}
                  onClick={event => event.stopPropagation()}
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.section>
    </div>
  );
}
