export type VoiceQueueEdit =
  | { op: 'add'; value: string }
  | { op: 'replace'; index: number; value: string }
  | { op: 'remove'; index: number }
  | { op: 'undo' };

export interface VoiceFrontlineResult {
  action: 'side_chat' | 'discuss_main' | 'enqueue_main' | 'interrupt_main' | 'steer_main' | 'edit_queue' | 'cancel_queue';
  reply: string;
  mainPrompt?: string;
  taskId?: string;
  edits?: VoiceQueueEdit[];
}

export interface VoiceTask {
  id: string;
  text: string;
  parts: string[];
  past: string[][];
  fromVoice: boolean;
  followUpTo?: string;
  discussion?: { question: string; answer: string };
}

// Distinguish an advice question from a request to draw or actually change something.
export function voiceAdviceOnly(text: string) {
  if (/查一下|查查|帮我查|搜一下|搜索|调研|检索|看看(?:文件|代码|仓库)|创建卡片|保存到|\b(?:search|research|look up|inspect)\b/i.test(text)) return false;
  if (/只(?:聊|讨论|说说)|just discuss/i.test(text)) return true;
  return /你觉得|你怎么看|你建议|有啥建议|有什么建议|推荐(?:哪|什么|的?方法)|如何(?:表现|创建|设计|选择)|该怎么|怎么.{0,12}比较好|继续讨论|what do you (?:think|recommend)|how (?:should|would) /i.test(text)
    && !/(?:画(?:一|个|出|下|在|到)|绘制|示意图|流程图|架构图|草图|帮我(?:改|做|实现)|改一下|改成|请执行|直接做|\b(?:draw|sketch|implement|update)\b)/i.test(text);
}

export function createVoiceTask(text: string, fromVoice: boolean, followUpTo?: string): VoiceTask {
  return { id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text, fromVoice, followUpTo, parts: [text], past: [] };
}

// Edits are atomic. Index zero is the task itself; removing it needs a separate cancellation.
export function editVoiceTask(task: VoiceTask, edits: VoiceQueueEdit[]): VoiceTask | null {
  if (!edits.length) return null;
  let parts = [...task.parts];
  const past = task.past.slice(-19);
  if (edits[0].op === 'undo') {
    const previous = past.pop();
    if (!previous || edits.length !== 1) return null;
    parts = previous;
  } else {
    past.push(task.parts);
    for (const edit of edits) {
      if (edit.op === 'undo') return null;
      if ('index' in edit && (!Number.isInteger(edit.index) || edit.index < 0 || edit.index >= parts.length)) return null;
      if (edit.op === 'remove') {
        if (edit.index === 0) return null;
        parts.splice(edit.index, 1);
      } else if (!edit.value.trim()) return null;
      else if (edit.op === 'replace') parts[edit.index] = edit.value.trim();
      else if (!parts.includes(edit.value.trim())) parts.push(edit.value.trim());
    }
  }
  const text = parts.join('\n');
  return text === task.text ? task : { ...task, text, parts, past };
}
