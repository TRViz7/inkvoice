import { useMemo, useState, type ReactNode } from 'react';
import { Check, FilePlus2, FolderOpen, PanelsTopLeft, Pencil, Search, Trash2, X } from 'lucide-react';
import type { VoiceFolioDesk } from './types.js';

export function InkHistory({ desk, workspaceName, zh, close, importFile, children }: {
  children?: ReactNode;
  workspaceName?: string;
  desk: VoiceFolioDesk;
  zh: boolean;
  close: () => void;
  importFile: () => void;
}) {
  const [query, setQuery] = useState('');
  const [edit, setEdit] = useState<{ id: string; title: string; deleting: boolean } | null>(null);
  const [limit, setLimit] = useState(40);
  const date = useMemo(() => new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-GB', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }), [zh]);
  const pages = useMemo(() => {
    const term = query.trim().toLowerCase();
    return desk.folios.slice().reverse().filter(page => !term || page.title.toLowerCase().includes(term))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [desk.folios, query]);
  const live = desk.preview;
  const recent = !live && !desk.folios.length ? desk.recentInk : undefined;
  const showRecent = recent && recent.title.toLowerCase().includes(query.trim().toLowerCase());
  const separatePreview = live && !desk.folios.some(page => page.id === live.id);
  const labels = {
    history: zh ? '白板历史' : 'Whiteboard history',
    search: zh ? '搜索白板名称' : 'Search boards',
    cancel: zh ? '取消' : 'Cancel',
    rename: zh ? '重命名' : 'Rename',
    remove: zh ? '删除' : 'Delete',
    confirm: zh ? '确认删除' : 'Confirm deletion',
    save: zh ? '保存名称' : 'Save name'
  };
  const run = (action?: () => void) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    close();
    action?.();
  };
  return (
    <section className="ink-top-popover ink-history" role="dialog" aria-label={labels.history} onKeyDown={event => {
      if (event.key === 'Escape' && edit) {
        event.preventDefault();
        event.stopPropagation();
        setEdit(null);
      }
    }}>
      <div className="ink-history-head">
        <strong>{labels.history}</strong><small>{pages.length + Number(!!showRecent)}</small>
        {workspaceName && <span title={workspaceName}>{workspaceName}</span>}
        <button type="button" className="ink-pill" title={zh ? '关闭' : 'Close'} aria-label={zh ? '关闭' : 'Close'} onClick={close}><X /></button>
      </div>
      <div className="ink-history-actions">
        <button type="button" onClick={() => run(desk.onNewPage)}><FilePlus2 />{zh ? '新建空白画板' : 'New board'}</button>
        <button type="button" onClick={() => run(importFile)}><FolderOpen />{zh ? '导入' : 'Import'}</button>
      </div>
      <label className="ink-history-search">
        <Search />
        <input type="search" value={query} placeholder={labels.search} aria-label={labels.search} onChange={event => {
          setQuery(event.target.value);
          setEdit(null);
          setLimit(40);
        }} />
      </label>
      <div className="ink-history-list" key={query}>
        {recent && showRecent && (
          <button type="button" className="ink-history-open" title={recent.title} disabled={desk.textInput.busy} onClick={() => run(recent.open)}>
            <PanelsTopLeft /><span>{recent.title}</span>
          </button>
        )}
        {separatePreview && !query && (
          <button type="button" className="ink-history-open" aria-current={!desk.activeFolio} onClick={() => run(desk.onSelectLive)}>
            <i className="ink-live-dot" /><span>{live.title || (zh ? '正在生成…' : 'Generating…')}</span>
          </button>
        )}
        {pages.slice(0, limit).map(page => {
          const active = page.id === desk.activeFolio?.id || (!desk.activeFolio && page.id === live?.id);
          const locked = page.id === live?.id || desk.pageLocked?.(page);
          const editing = edit?.id === page.id && !locked;
          const timestamp = Date.parse(page.updatedAt);
          const reason = zh ? '正在处理或有未保存的更改' : 'In progress or unsaved changes';
          return (
            <div className={`ink-history-row${active ? ' is-active' : ''}`} key={page.id}>
              {editing ? (
                <form onSubmit={event => {
                  event.preventDefault();
                  if (edit.deleting) desk.onDeletePage?.(page.id);
                  else desk.onRenamePage?.(page.id, edit.title);
                  setEdit(null);
                }}>
                  {edit.deleting ? <span title={page.title}>{zh ? '删除「' : 'Delete “'}{page.title}{zh ? '」？' : '”?'}</span> : (
                    <input autoFocus aria-label={labels.rename} maxLength={120} value={edit.title} onFocus={e => e.target.select()}
                      onChange={e => setEdit({ ...edit, title: e.target.value })} />
                  )}
                  <button type="button" onClick={() => setEdit(null)}>{labels.cancel}</button>
                  <button type="submit" className={edit.deleting ? 'ink-delete-confirm' : 'ink-pill'}
                    disabled={!edit.deleting && !edit.title.trim()} aria-label={edit.deleting ? labels.confirm : labels.save}
                    title={edit.deleting ? labels.confirm : labels.save}>
                    {edit.deleting ? labels.confirm : <Check />}
                  </button>
                </form>
              ) : (
                <>
                  <button type="button" className="ink-history-open" aria-current={active} title={page.title}
                    onClick={() => run(page.id === live?.id ? desk.onSelectLive : () => desk.onSelectFolio(page.id))}>
                    {page.id === live?.id ? <i className="ink-live-dot" /> : active ? <Check /> : <PanelsTopLeft />}
                    <span>{page.title}</span>
                    {Number.isFinite(timestamp) && <time dateTime={page.updatedAt}>{date.format(timestamp)}</time>}
                  </button>
                  <button type="button" className="ink-pill" disabled={locked} title={locked ? reason : labels.rename}
                    aria-label={`${labels.rename} ${page.title}`} onClick={() => setEdit({ id: page.id, title: page.title, deleting: false })}><Pencil /></button>
                  <button type="button" className="ink-pill ink-history-delete" disabled={locked} title={locked ? reason : labels.remove}
                    aria-label={`${labels.remove} ${page.title}`} onClick={() => setEdit({ id: page.id, title: page.title, deleting: true })}><Trash2 /></button>
                </>
              )}
            </div>
          );
        })}
        {pages.length > limit && <button type="button" className="ink-pill" onClick={() => setLimit(n => n + 40)}>{zh ? '加载更多' : 'Load more'}</button>}
        {!pages.length && !showRecent && (!live || query) && <p>{query ? (zh ? '没有匹配的白板' : 'No matches') : (zh ? '暂无白板' : 'No whiteboards yet')}</p>}
        {!query && children && <details className="ink-examples">
          <summary>{zh ? '快速开始' : 'Quick start'}</summary>
          <div onClick={event => { if ((event.target as Element).closest('button')) close(); }}>{children}</div>
        </details>}
      </div>
    </section>
  );
}
