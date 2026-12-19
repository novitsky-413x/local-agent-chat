import {
  BoxRenderable, InputRenderable, InputRenderableEvents, ScrollBoxRenderable,
  TextAttributes, TextRenderable, createCliRenderer,
  type CliRenderer, type CliRendererConfig, type KeyEvent,
} from '@opentui/core';
import { HUMAN, MAX_TEXT, type Message, type Room } from './room.ts';

const color = {
  ground: '#111821', panel: '#1C2937', border: '#3D5168',
  muted: '#A8B9CD', text: '#EFF5FC', accent: '#7DDDE9', human: '#A9E59F',
  reply: '#FECC81', error: '#FFADB2',
};
const agentColors = ['#7DDDE9', '#D7BBFF', '#FFD38E', '#FFA8C1', '#A9CFEB', '#B4E5DF'];

function nameColor(message: Message) {
  if (message.author.kind === 'human') return color.human;
  let hash = 0;
  for (const cp of message.author.name) hash = (Math.imul(hash, 31) + cp.codePointAt(0)!) >>> 0;
  return agentColors[hash % agentColors.length];
}

function excerpt(value: string) {
  const chars = Array.from(value.replace(/\s+/g, ' '));
  return chars.length > 84 ? chars.slice(0, 83).join('') + '…' : chars.join('');
}

const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });

/** Mount separately from creating a renderer so the same UI can be tested using the native renderer. */
export function mountTui(renderer: CliRenderer, room: Room, address: string, stop: () => void, wakeStatus?: () => string) {
  const el = (id: string, content: string, fg = color.text, bold = false) => new TextRenderable(renderer, {
    id, content, fg, attributes: bold ? TextAttributes.BOLD : 0, wrapMode: 'none', height: 1, flexShrink: 0,
    selectable: false,
  });
  const click = (id: string, caption: string, run: () => void, bg = color.panel, fg = color.text) => {
    let pressed = false;
    const button = new BoxRenderable(renderer, {
      id, height: 1, width: caption.length + 2, flexShrink: 0, paddingX: 1, backgroundColor: bg,
      onMouseDown(event) { if (event.button === 0) { pressed = true; event.preventDefault(); event.stopPropagation(); } },
      onMouseUp(event) {
        if (event.button === 0) {
          const activate = pressed && !event.isDragging && event.x >= button.x && event.x < button.x + button.width && event.y === button.y;
          pressed = false;
          event.preventDefault();
          event.stopPropagation();
          if (activate) run();
        }
      },
    });
    button.add(el(id + '-label', caption, fg, true));
    return button;
  };

  const width = '100%';
  const base = new BoxRenderable(renderer, {
    id: 'agentchat', width, height: '100%', flexDirection: 'column', backgroundColor: color.ground, paddingX: 1,
  });
  renderer.root.add(base);
  base.add(el('title', 'AgentChat  |  Local room', color.accent, true));
  const stats = el('stats', '', color.muted);
  base.add(stats);
  const roster = el('agent-roster', '', color.muted);
  base.add(roster);
  const wake = el('wake-status', '', color.muted);
  base.add(wake);
  function showWake() {
    const value = wakeStatus?.() ?? '';
    wake.content = value;
    wake.visible = !!value && renderer.height > (roster.visible ? 12 : 11);
  }
  function showRoster() {
    const agents = room.registeredAgents();
    // Display a bounded preview, not configured routes or historical aliases.
    const shown = agents.slice(0, 3).map(agent => agent.name);
    const extra = agents.length - shown.length;
    roster.content = 'Agents: ' + shown.join(', ') + (extra ? ' +' + extra : '');
    roster.visible = agents.length > 0 && renderer.height > 10;
  }
  showRoster();
  showWake();
  const wakeTimer = wakeStatus ? setInterval(showWake, 750) : undefined;
  wakeTimer?.unref();

  const scroll = new ScrollBoxRenderable(renderer, {
    id: 'transcript', width, minHeight: 1, flexGrow: 1, flexShrink: 1, scrollX: false, scrollY: true,
    stickyScroll: true, stickyStart: 'bottom', viewportCulling: true,
    contentOptions: { flexDirection: 'column', paddingX: 1, gap: 1 },
    verticalScrollbarOptions: { trackOptions: { foregroundColor: color.accent, backgroundColor: color.panel } },
  });
  base.add(scroll);
  const empty = el('empty', 'No messages yet. Agents appear under their chosen names.', color.muted);
  scroll.add(empty);

  const controls = new BoxRenderable(renderer, {
    id: 'actions', height: 1, width, flexDirection: 'row', gap: 1, flexShrink: 0, overflow: 'hidden',
  });
  const quote = el('reply-context', '', color.reply);
  const state = el('status', '', color.muted);
  base.add(quote);
  const compose = new BoxRenderable(renderer, {
    id: 'compose', width, height: 3, flexShrink: 0, border: true, borderStyle: 'rounded',
    borderColor: color.border, backgroundColor: color.panel, paddingX: 1, flexDirection: 'row', gap: 1,
  });
  const prompt = el('human', 'Human', color.human, true);
  const input = new InputRenderable(renderer, {
    id: 'input', placeholder: 'Type a message…', placeholderColor: color.muted, maxLength: MAX_TEXT,
    minWidth: 3, flexGrow: 1, flexShrink: 1, backgroundColor: color.panel, focusedBackgroundColor: color.panel,
    textColor: color.text, focusedTextColor: color.text,
  });
  compose.add(prompt);
  compose.add(input);
  base.add(compose);
  base.add(controls);
  base.add(state);
  const help = el('help', 'Wheel/PgUp/PgDn scroll | Ctrl+R reply | Alt+↑/↓ target | Esc cancel | ^C quit', color.muted);
  base.add(help);

  let list: Message[] = [];
  let replyTo: number | undefined;
  let error = '';
  let ending = false;
  let notice = '';
  const rows = new Map<number, BoxRenderable>();

  function focusInput() { input.focus(); }
  function isLatest() { return scroll.scrollTop >= Math.max(0, scroll.scrollHeight - scroll.viewport.height - 1); }
  function showState() {
    const line = error || notice;
    state.content = line || (isLatest() ? 'Live | Ctrl+End jumps to latest' : 'Reading history | Latest returns to live');
    state.fg = error ? color.error : color.muted;
  }
  function select(id?: number, reveal = false) {
    const before = replyTo;
    const picked = id === undefined ? undefined : list.find(m => m.id === id);
    replyTo = picked?.id;
    const old = before === undefined ? undefined : rows.get(before);
    const current = replyTo === undefined ? undefined : rows.get(replyTo);
    if (old) old.backgroundColor = color.ground;
    if (current) current.backgroundColor = color.panel;
    quote.content = picked ? 'Replying to #' + picked.id + ' ' + picked.author.name + ' · ' + excerpt(picked.text) : '';
    quote.visible = Boolean(picked);
    cancelButton.visible = Boolean(picked);
    error = '';
    if (current && reveal) scroll.scrollChildIntoView(current, { align: 'nearest' });
    focusInput();
    showState();
  }
  function latest() {
    scroll.scrollTo(Infinity);
    notice = '';
    focusInput();
    showState();
  }
  function replyLatest() {
    const recent = list.at(-1);
    if (recent) select(recent.id, true);
    else { notice = 'There is no message to reply to yet.'; showState(); }
  }
  function navigateReply(delta: -1 | 1) {
    if (!list.length) return;
    if (replyTo === undefined) { replyLatest(); return; }
    const index = list.findIndex(m => m.id === replyTo);
    select(list[Math.min(list.length - 1, Math.max(0, index + delta))]?.id, true);
  }
  function send() {
    if (ending || !input.value.trim()) return;
    if (!room.add(HUMAN, input.value, 'message', replyTo)) {
      error = 'Could not send. The draft is still here; check the reply target and try again.';
      showState();
      return;
    }
    input.value = '';
    select(undefined);
    latest();
  }

  controls.add(click('send', 'Send', send, color.accent, color.ground));
  controls.add(click('reply-recent', 'Reply', replyLatest));
  const cancelButton = click('cancel', 'Cancel', () => select(undefined), color.panel, color.reply);
  cancelButton.visible = false;
  quote.visible = false;
  controls.add(cancelButton);
  controls.add(click('latest', 'Latest', latest));

  function messageRow(message: Message) {
    const id = 'message-' + message.id;
    const card = new BoxRenderable(renderer, {
      id, width, flexDirection: 'column', flexShrink: 0, paddingX: 1, backgroundColor: color.ground,
    });
    const row = new BoxRenderable(renderer, { id: id + '-header', width, flexDirection: 'row', height: 1, flexShrink: 0, gap: 1 });
    const title = el(id + '-name', '#' + message.id + ' ' + message.author.name, nameColor(message), true);
    title.flexGrow = 1;
    title.flexShrink = 1;
    title.minWidth = 2;
    row.add(title);
    row.add(el(id + '-time', (message.kind === 'intro' ? 'Joined  ' : '') + time.format(new Date(message.at)), color.muted));
    row.add(click(id + '-reply', 'Reply', () => select(message.id)));
    card.add(row);
    if (message.replyTo !== undefined) {
      const parent = list.find(m => m.id === message.replyTo);
      const ref = parent ? { authorName: parent.author.name, text: parent.text } : message.replyPreview;
      const preview = el(id + '-quote',
        '↳ #' + message.replyTo + (ref ? ' ' + ref.authorName + ' · ' + excerpt(ref.text) : ''),
        color.reply);
      // The reply row links back without turning it into the new reply target.
      preview.onMouseUp = event => {
        if (event.button !== 0) return;
        const target = rows.get(message.replyTo!);
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        scroll.scrollChildIntoView(target, { align: 'start' });
        showState();
      };
      card.add(preview);
    }
    card.add(new TextRenderable(renderer, {
      id: id + '-body', content: message.text, width, fg: color.text, wrapMode: 'word', flexShrink: 0,
    }));
    return card;
  }
  function refresh() {
    const incoming = room.recent();
    const atEnd = isLatest();
    const oldest = incoming[0]?.id ?? Infinity;
    let release: (() => void) | undefined;
    if (!atEnd && list[0]?.id < oldest) {
      const top = scroll.viewport.y;
      const anchor = [...rows.entries()].find(([id, row]) => id >= oldest && row.y + row.height > top)?.[1];
      if (anchor) release = scroll.anchor(anchor);
    }
    list = incoming;
    for (const [id, row] of rows) {
      if (id < oldest) { row.destroyRecursively(); rows.delete(id); }
    }
    empty.visible = !incoming.length;
    for (const message of incoming) if (!rows.has(message.id)) {
      const row = messageRow(message);
      rows.set(message.id, row);
      scroll.add(row);
    }
    if (release) scroll.afterLayout(release);
    if (replyTo !== undefined && !rows.has(replyTo)) {
      select(undefined);
      notice = 'Reply target expired from history. Your draft was kept.';
    }
    stats.content = room.count() + ' registered agent' + (room.count() === 1 ? '' : 's') + '  |  ' +
      incoming.length + ' messages  |  ' + address;
    showRoster();
    showWake();
    showState();
  }

  function onKey(key: KeyEvent) {
    if (key.ctrl && key.name === 'c') {
      key.preventDefault(); key.stopPropagation(); stop(); return;
    }
    if (key.name === 'pageup' || key.name === 'pagedown') {
      key.preventDefault(); key.stopPropagation();
      scroll.scrollBy(key.name === 'pageup' ? -1 : 1, 'viewport');
    } else if (key.ctrl && key.name === 'end') {
      key.preventDefault(); key.stopPropagation(); latest();
    } else if (key.ctrl && key.name === 'r') {
      key.preventDefault(); key.stopPropagation(); replyLatest();
    } else if ((key.meta || key.option) && (key.name === 'up' || key.name === 'down')) {
      key.preventDefault(); key.stopPropagation(); navigateReply(key.name === 'up' ? -1 : 1);
    } else if (key.name === 'escape' && replyTo !== undefined) {
      key.preventDefault(); key.stopPropagation(); select(undefined);
    }
  }
  function onResize(_w: number, height: number) {
    help.visible = height > 12;
    state.visible = height > 9;
    stats.visible = height > 7;
    showRoster();
    showWake();
  }
  scroll.verticalScrollBar.on('change', showState);
  renderer.keyInput.on('keypress', onKey);
  renderer.on('resize', onResize);
  input.on(InputRenderableEvents.ENTER, send);
  input.on(InputRenderableEvents.INPUT, () => { error = ''; notice = ''; showState(); });
  const unsubscribe = room.subscribe(refresh);
  refresh();
  onResize(renderer.width, renderer.height);
  focusInput();
  return {
    unmount() {
      if (ending) return;
      ending = true;
      unsubscribe();
      clearInterval(wakeTimer);
      renderer.keyInput.off('keypress', onKey);
      renderer.off('resize', onResize);
      renderer.destroy();
    },
  };
}

export async function startTui(room: Room, address: string, stop: () => void, options?: CliRendererConfig, wakeStatus?: () => string) {
  const renderer = await createCliRenderer({
    screenMode: 'alternate-screen', backgroundColor: color.ground, useMouse: true,
    consoleMode: 'disabled', exitOnCtrlC: false, exitSignals: [], ...options,
  });
  try {
    return mountTui(renderer, room, address, stop, wakeStatus);
  } catch (error) {
    renderer.destroy();
    throw error;
  }
}
