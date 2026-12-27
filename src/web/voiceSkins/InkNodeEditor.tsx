import { Check, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { boardLabel, type VoiceInkStep } from '../../shared/voiceInk.js';
import { objectId } from './inkEditing.js';

export type NodeCommand = 'box' | 'arrow' | 'edit';

export function InkNodeEditor({ command, source, nodes, zh, onSave, onClose }: {
  command: NodeCommand;
  source?: VoiceInkStep;
  nodes: VoiceInkStep[];
  zh: boolean;
  onSave: (step: VoiceInkStep) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const editing = command === 'edit';
  const linking = command === 'arrow';
  const [connected, setConnected] = useState(true);
  const box = editing ? source?.op === 'box' : command === 'box';
  const [label, setLabel] = useState(editing && source ? boardLabel(source) : '');
  const [detail, setDetail] = useState(editing ? source?.detail ?? '' : '');
  const targets = nodes.filter(node => node.id !== source?.id);
  const [to, setTo] = useState(targets[0]?.id ?? '');
  const title = editing ? (zh ? '编辑内容' : 'Edit content') : linking ? (zh ? '连接节点' : 'Connect nodes')
    : source ? (zh ? '添加分支' : 'Add branch') : (zh ? '添加节点' : 'Add node');
  const cancel = zh ? '取消' : 'Cancel';
  const valid = linking ? !!source && targets.some(node => node.id === to) : !!label.trim() && (!editing || !!source);

  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    el?.querySelector<HTMLElement>('input:not([type=checkbox])')?.focus();
    return () => el?.close();
  }, []);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <dialog ref={dialog} className="ink-node-dialog voice-skin-portal" aria-labelledby={heading}
      onCancel={onClose} onKeyDown={e => e.stopPropagation()} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <form onSubmit={e => {
        e.preventDefault();
        if (!valid) return;
        const id = objectId();
        const text = label.trim();
        if (command === 'arrow') onSave({ id, op: 'arrow', from: source!.id, to, label: text || undefined });
        else if (command === 'edit') onSave({ id, op: 'transform', to: source!.id, label: text, detail: box ? detail.trim() : undefined });
        else onSave({ id, op: command, layout: 'compact', label: text, from: connected ? source?.id : undefined,
          relativeTo: connected ? undefined : source?.id, detail: box ? detail.trim() || undefined : undefined });
      }}>
        <header><strong id={heading}>{title}</strong>
          <button type="button" aria-label={cancel} title={cancel} onClick={onClose}><X size={16} /></button>
        </header>
        <div>
          {source && linking && <p>{zh ? '起点：' : 'From: '}{boardLabel(source)}</p>}
          {source && !editing && !linking && <label className="ink-node-connect">
            <input type="checkbox" checked={connected} onChange={event => setConnected(event.target.checked)} />
            <span>{zh ? '连到：' : 'Connect to: '}{boardLabel(source)}</span>
          </label>}
          {linking && <fieldset className="ink-node-targets"><legend>{zh ? '目标节点' : 'Target'}</legend>
            {targets.map(node => <label className="ink-node-connect" key={node.id}>
              <input type="radio" name="target" checked={to === node.id} onChange={() => setTo(node.id)} />{boardLabel(node)}
            </label>)}
          </fieldset>}
          <label>{linking ? (zh ? '关系（可选）' : 'Relation (optional)') : box ? (zh ? '标题' : 'Title') : (zh ? '文字' : 'Text')}
            <input required={!linking} maxLength={100} value={label} onChange={e => setLabel(e.target.value)} />
          </label>
          {box && <label>{zh ? '说明（可选）' : 'Notes (optional)'}
            <textarea rows={3} maxLength={240} value={detail} onChange={e => setDetail(e.target.value)} />
          </label>}
        </div>
        <footer><button type="submit" disabled={!valid}><Check size={16} />{zh ? '确认' : 'Apply'}</button></footer>
      </form>
    </dialog>, document.body
  );
}
