import qrcode from 'qrcode-generator';
import './style.css';
import { rollDiceDetailed, rollTrace, type Die } from './core/dice';
import {
  createGame,
  exportGame,
  gameKey,
  isFullGame,
  matchesSeen,
  playerNames,
  reveal,
  rollNext,
  verifyGame,
  type Game,
  type PublicGame,
} from './core/game';
import { activeRolls, canRedo, canUndo, currentRoll, redo, sumOf, undo } from './core/history';
import { normalizeWords, randomSalt } from './core/keygen';
import { isDiceColor, isThemeSetting, isThinkSeconds, resolveTheme, type Settings, type ThemeSetting } from './core/settings';
import { sumDistribution, turnTotals } from './core/stats';
import { errorMessage, GAME_KEY, loadGame, loadRoom, loadSettings, saveGame, saveRoom, saveSettings } from './core/storage';
import { SYNC_URL } from './sync/config';
import { openLink, type CloseReason, type Link, type LinkStatus } from './sync/link';
import {
  cmdMessage,
  END_MESSAGE,
  joinIdFromHash,
  newRoom,
  parseIncoming,
  roomUrl,
  stateMessage,
  stateVersion,
  type Cmd,
  type Incoming,
  type RoomInfo,
} from './sync/protocol';
import { playRobber } from './ui/sound';
import { cipherViewHtml, dieSvg, dieTheme, formatElapsed, histogramSvg, recentHtml } from './ui/views';
import { startWakeLock, type WakeStatus } from './ui/wakeLock';

// ---------------------------------------------------------------------------
// DOM lookup

const el = <T extends HTMLElement>(id: string, ctor: { new (): T; prototype: T }): T => {
  const node = document.getElementById(id);
  if (!(node instanceof ctor)) throw new Error(`要素 #${id} が見つからないか、型が想定と異なります`);
  return node;
};

const dom = {
  stage: el('dice-stage', HTMLDivElement),
  die1: el('die1', HTMLDivElement),
  die2: el('die2', HTMLDivElement),
  sum: el('sum', HTMLElement),
  robber: el('robber', HTMLDivElement),
  btnUndo: el('btn-undo', HTMLButtonElement),
  btnRoll: el('btn-roll', HTMLButtonElement),
  btnRedo: el('btn-redo', HTMLButtonElement),
  recent: el('recent', HTMLDivElement),
  cipher: el('cipher', HTMLDivElement),
  clockLabel: el('clock-label', HTMLParagraphElement),
  timer: el('timer', HTMLDivElement),
  turnsBox: el('turns-box', HTMLDivElement),
  turns: el('turns', HTMLOListElement),
  think: el('think', HTMLDivElement),
  count: el('count', HTMLElement),
  voided: el('voided', HTMLSpanElement),
  wake: el('wake', HTMLElement),
  commitment: el('commitment', HTMLElement),
  chart: el('chart', HTMLDivElement),
  badge: el('phase-badge', HTMLSpanElement),
  syncStatus: el('sync-status', HTMLButtonElement),
  btnLink: el('btn-link', HTMLButtonElement),
  btnSettings: el('btn-settings', HTMLButtonElement),
  btnMenu: el('btn-menu', HTMLButtonElement),
  menu: el('game-menu', HTMLDivElement),
  btnReveal: el('btn-reveal', HTMLButtonElement),
  btnNew: el('btn-new', HTMLButtonElement),
  commitBox: el('commit-box', HTMLDivElement),
  btnCommitToggle: el('btn-commit-toggle', HTMLButtonElement),
  commitDetail: el('commit-detail', HTMLDivElement),
  commitNote: el('commit-note', HTMLParagraphElement),
  // setup
  dlgSetup: el('dlg-setup', HTMLDialogElement),
  setupForm: el('setup-form', HTMLFormElement),
  wordFields: el('word-fields', HTMLDivElement),
  btnAddWord: el('btn-add-word', HTMLButtonElement),
  btnSetupCancel: el('btn-setup-cancel', HTMLButtonElement),
  btnStart: el('btn-start', HTMLButtonElement),
  setupError: el('setup-error', HTMLParagraphElement),
  // settings
  dlgSettings: el('dlg-settings', HTMLDialogElement),
  setThink: el('set-think', HTMLInputElement),
  setSound: el('set-sound', HTMLInputElement),
  // reveal
  dlgReveal: el('dlg-reveal', HTMLDialogElement),
  revealChecks: el('reveal-checks', HTMLUListElement),
  rvKey: el('rv-key', HTMLElement),
  rvSalt: el('rv-salt', HTMLElement),
  rvWords: el('rv-words', HTMLElement),
  rvCommit: el('rv-commit', HTMLElement),
  btnExport: el('btn-export', HTMLButtonElement),
  btnNewFromReveal: el('btn-new-from-reveal', HTMLButtonElement),
  // other devices
  dlgLink: el('dlg-link', HTMLDialogElement),
  linkQr: el('link-qr', HTMLDivElement),
  linkUrl: el('link-url', HTMLInputElement),
  linkState: el('link-state', HTMLParagraphElement),
  btnLinkEnd: el('btn-link-end', HTMLButtonElement),
  btnLinkShare: el('btn-link-share', HTMLButtonElement),
  toast: el('toast', HTMLDivElement),
};

const ANIM_MS = 700;
const RECENT_LIMIT = 20;
const MAX_PLAYERS = 8;
const INITIAL_PLAYERS = 4;

// ---------------------------------------------------------------------------
// state

interface AppState {
  readonly game: Game | null;
  readonly settings: Settings;
  /** true while the roll animation runs: all inputs are ignored (連打防止) */
  readonly busy: boolean;
  readonly wake: WakeStatus;
  /** full commitment shown? null = automatic (expanded until the first roll, for taking a photo) */
  readonly commitExpanded: boolean | null;
  readonly sync: SyncState;
}

/** host: this device has the key and serves its game; viewer: shows the host's game and asks the host to act */
type SyncState =
  | { readonly role: 'off' }
  | { readonly role: 'host'; readonly room: RoomInfo; readonly link: LinkStatus; readonly viewers: number }
  | {
      readonly role: 'viewer';
      readonly link: LinkStatus;
      readonly hostOnline: boolean;
      /** the host's game as last received: no key until it is revealed */
      readonly game: PublicGame | null;
      /** host clock minus this clock, so turn times agree across devices */
      readonly offset: number;
    };

let state: AppState = {
  game: null,
  settings: loadSettings(),
  busy: false,
  wake: { kind: 'unsupported' },
  commitExpanded: null,
  sync: { role: 'off' },
};

const setState = (patch: Partial<AppState>): void => {
  state = { ...state, ...patch };
  render();
};

/** the game on screen: this device's own, or the host's when this device is a viewer */
const shownGame = (): PublicGame | null => (state.sync.role === 'viewer' ? state.sync.game : state.game);

/** the host's clock on a viewer */
const clockNow = (): number => Date.now() + (state.sync.role === 'viewer' ? state.sync.offset : 0);

/** the connection to the relay (a side effect, so it lives outside the state) */
let link: Link | null = null;

/** the game a roll is landing on: saved and sent at once, but on screen only once the dice land */
let landing: Game | null = null;
/** the newest game, for sending it again (a device joined, the link came back): mid-roll that is the one landing */
const newestGame = (): Game | null => landing ?? state.game;

/** sends this device's game to the viewers, when hosting */
const publish = (game: Game | null): void => {
  if (state.sync.role === 'host' && game !== null) link?.send(stateMessage(game, Date.now()));
};

let toastTimer: number | undefined;
const toast = (message: string, kind: 'error' | 'info' = 'error'): void => {
  dom.toast.textContent = message;
  dom.toast.className = `toast show ${kind}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (dom.toast.className = `toast ${kind}`), kind === 'error' ? 6000 : 4000);
};

/** persists and applies a new game state */
const commitGame = (game: Game | null, patch: Partial<AppState> = {}): void => {
  // a viewer shows the host's game and must never overwrite this device's own saved one
  if (state.sync.role === 'viewer') return;
  const saved = saveGame(game);
  if (!saved.ok) toast(saved.error);
  setState({ ...patch, game });
  publish(game);
};

// ---------------------------------------------------------------------------
// rendering

const renderDice = (a: Die | null, b: Die | null): void => {
  dom.die1.innerHTML = dieSvg(a, dieTheme(state.settings.diceColor, 1), 'die1');
  dom.die2.innerHTML = dieSvg(b, dieTheme(state.settings.diceColor, 2), 'die2');
};

const renderCipherFinal = (game: Game | null): void => {
  const cur = game === null ? undefined : currentRoll(game.history);
  if (game === null || cur === undefined) {
    dom.cipher.innerHTML = cipherViewHtml({ counter: null, round: 0, snapshot: null, blocks: null });
    return;
  }
  const key = gameKey(game);
  const trace = rollTrace(key, cur.counter);
  const detail = rollDiceDetailed(key, cur.counter);
  dom.cipher.innerHTML = cipherViewHtml({
    counter: cur.counter,
    round: 254,
    snapshot: trace.snapshots[trace.snapshots.length - 1] ?? null,
    blocks: detail.blocks,
  });
};

const shortHex = (h: string): string => (h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);

const renderCommitment = (game: PublicGame | null): void => {
  if (game === null) {
    dom.commitment.textContent = '—';
    dom.commitBox.className = 'commit-box';
    dom.commitDetail.hidden = true;
    dom.btnCommitToggle.hidden = true;
    return;
  }
  const fresh = game.history.log.length === 0 && game.phase === 'playing';
  const expanded = state.commitExpanded ?? fresh;
  dom.commitment.textContent = expanded ? game.commitment : shortHex(game.commitment);
  dom.commitment.title = game.commitment;
  dom.commitBox.className = `commit-box${expanded ? ' expanded' : ''}${fresh ? ' spotlight' : ''}`;
  dom.commitDetail.hidden = !expanded;
  dom.commitNote.hidden = !fresh;
  dom.btnCommitToggle.hidden = false;
  dom.btnCommitToggle.textContent = expanded ? 'たたむ' : '全体を表示';
  dom.btnCommitToggle.setAttribute('aria-expanded', String(expanded));
};

/** index of the player whose turn is running (the one who made the latest active roll), -1 if none */
const currentPlayer = (g: PublicGame): number => {
  const n = activeRolls(g.history).length;
  return g.phase === 'playing' && n > 0 && g.players.length > 0 ? (n - 1) % g.players.length : -1;
};

/** names are user text: built as nodes, never through innerHTML */
const renderTurns = (game: PublicGame | null): void => {
  dom.turnsBox.hidden = game === null || game.players.length === 0;
  if (game === null || game.players.length === 0) return;
  const totals = turnTotals(activeRolls(game.history), game.players.length, game.revealedAt ?? clockNow());
  // after the reveal nobody has a turn: no peg
  const now = game.phase === 'revealed' ? -1 : currentPlayer(game);
  dom.turns.replaceChildren(
    ...game.players.map((name, i) => {
      const li = document.createElement('li');
      const who = document.createElement('span');
      const time = document.createElement('b');
      li.className = i === now ? 'now' : '';
      who.textContent = name;
      time.textContent = formatElapsed(totals[i] ?? 0);
      li.append(who, time);
      return li;
    }),
  );
};

const renderClockLabel = (game: PublicGame | null): void => {
  // after the reveal nobody has a turn, and the 終了 written below needs no label
  dom.clockLabel.hidden = game?.phase === 'revealed';
  const i = game === null ? -1 : currentPlayer(game);
  const name = game?.players[i];
  // whose turn is the headline: the time right under it reads as that player's, so it needs no label of its own
  dom.clockLabel.classList.toggle('turn', name !== undefined);
  if (name === undefined) {
    dom.clockLabel.textContent = 'サイコロを振ってからの時間';
    return;
  }
  const who = document.createElement('b');
  who.className = 'whose';
  who.textContent = name;
  dom.clockLabel.replaceChildren(who, 'の番');
};

const updateTimer = (): void => {
  const game = shownGame();
  renderTurns(game);
  const cur = game === null ? undefined : currentRoll(game.history);
  if (game === null || game.phase !== 'playing' || cur === undefined || state.busy) {
    dom.timer.textContent = game?.phase === 'revealed' ? '終了' : '--:--';
    dom.timer.className = 'timer';
    dom.think.textContent = '';
    return;
  }
  const elapsed = clockNow() - cur.at;
  const limit = state.settings.thinkSeconds * 1000;
  dom.timer.textContent = formatElapsed(elapsed);
  dom.timer.className = `timer${elapsed >= 2 * limit ? ' over' : elapsed >= limit ? ' warn' : ''}`;
  dom.think.textContent = elapsed >= limit ? `長考中（目安 ${formatElapsed(limit)} を超えています）` : '';
};

/** the roll / undo / redo buttons work now (on a viewer: only while the host is there to carry them out) */
const canAct = (): boolean => {
  const s = state.sync;
  return (
    !state.busy && shownGame()?.phase === 'playing' && (s.role !== 'viewer' || (s.link.kind === 'open' && s.hostOnline))
  );
};

const CLOSED_TEXT: Readonly<Record<CloseReason, string>> = {
  replaced: '別のタブが親機になりました',
  forbidden: '部屋に入れませんでした（親機の確認に失敗しました）',
  'no-room': '部屋が見つかりません（親機がつなぐのをやめたか、1日使われず期限が切れました）',
  ended: '同期は終了しました（親機がつなぐのをやめたか、1日使われず期限が切れました）',
};

/** the pill in the top bar: [text, short text for a phone's top bar (room for ~3 characters), state class] */
const syncPill = (s: SyncState): [string, string, string] | null => {
  switch (s.role) {
    case 'off':
      return null;
    case 'host':
      return s.link.kind === 'open' ? [`同期中 ${s.viewers}台`, `${s.viewers}台`, 'on'] : ['再接続中…', '再接続', 'wait'];
    case 'viewer':
      if (s.link.kind === 'closed') return ['同期終了', '終了', 'off'];
      if (s.link.kind !== 'open') return ['再接続中…', '再接続', 'wait'];
      return s.hostOnline ? ['親機と同期中', '同期中', 'on'] : ['親機を待っています', '待機中', 'wait'];
  }
};

const textSpan = (cls: string, text: string): HTMLSpanElement => {
  const span = document.createElement('span');
  span.className = cls;
  span.textContent = text;
  return span;
};

const linkStateText = (s: SyncState): string => {
  if (s.role !== 'host') return '';
  if (s.link.kind === 'connecting') return 'サーバーに接続しています…';
  if (s.link.kind !== 'open') return '再接続しています…';
  return s.viewers === 0 ? 'まだ端末はつながっていません' : `${s.viewers}台の端末がつながっています`;
};

const renderSync = (game: PublicGame | null): void => {
  const s = state.sync;
  const viewer = s.role === 'viewer';
  const revealed = game?.phase === 'revealed';
  const pill = syncPill(s);
  dom.syncStatus.hidden = pill === null;
  dom.syncStatus.replaceChildren(textSpan('full', pill?.[0] ?? ''), textSpan('short', pill?.[1] ?? ''));
  dom.syncStatus.className = `sync-status ${pill?.[2] ?? ''}`;
  dom.syncStatus.setAttribute('aria-label', pill?.[0] ?? '');
  dom.syncStatus.title = `${pill?.[0] ?? ''}（${viewer ? '押すと親機から切断します' : '押すとつなぐ設定を開きます'}）`;
  // a viewer can start nothing of its own: only look at the verification once the host reveals the key
  dom.btnLink.hidden = viewer || SYNC_URL === '';
  dom.btnLink.textContent = s.role === 'host' ? 'つないでいる端末…' : 'ほかの端末とつなぐ…';
  dom.btnNew.hidden = viewer;
  dom.btnNewFromReveal.hidden = viewer;
  dom.btnReveal.hidden = viewer && !revealed;
  dom.btnMenu.hidden = viewer && !revealed;
  dom.linkState.textContent = linkStateText(s);
};

const render = (): void => {
  const { busy, sync } = state;
  const game = shownGame();
  const history = game?.history;
  const cur = history === undefined ? undefined : currentRoll(history);

  if (!busy) {
    renderDice(cur?.d1 ?? null, cur?.d2 ?? null);
    // the cipher view needs the key: a viewer has it only after the reveal
    renderCipherFinal(sync.role === 'viewer' ? (game !== null && isFullGame(game) ? game : null) : state.game);
    const s = cur === undefined ? null : sumOf(cur);
    dom.sum.className = `sum${s === 7 ? ' seven' : ''}`;
    dom.sum.innerHTML = s === null ? '' : `合計<b>${s}</b>`;
  }

  const can = canAct();
  dom.btnRoll.disabled = !can;
  dom.btnUndo.disabled = !can || history === undefined || !canUndo(history);
  dom.btnRedo.disabled = !can || history === undefined || !canRedo(history);
  dom.btnReveal.disabled = busy || game === null;
  dom.btnReveal.textContent = game?.phase === 'revealed' ? '検証結果を見る' : 'ゲーム終了（鍵を公開）…';
  dom.btnNew.disabled = busy;
  dom.badge.hidden = game?.phase !== 'revealed';
  renderSync(game);

  const log = history?.log ?? [];
  dom.recent.innerHTML = recentHtml(log, RECENT_LIMIT, cur?.counter ?? null);
  const active = history === undefined ? [] : activeRolls(history);
  const cancelled = log.length - active.length;
  dom.count.textContent = String(active.length);
  dom.voided.textContent = cancelled > 0 ? `（取消 ${cancelled}）` : '';
  renderCommitment(game);
  renderClockLabel(game);
  dom.chart.innerHTML = histogramSvg(sumDistribution(active), active.length);

  // shown only while it works: when the browser has no wake lock there is nothing the players could do about it
  dom.wake.hidden = state.wake.kind !== 'active';

  updateTimer();
};

// ---------------------------------------------------------------------------
// roll / undo / redo

const easeOutCubic = (p: number): number => 1 - (1 - p) ** 3;

/** rAF-driven animation with a timeout fallback (rAF is paused in background tabs) */
const animate = (ms: number, onFrame: (p: number) => void): Promise<void> =>
  new Promise((resolve) => {
    const start = performance.now();
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      onFrame(1);
      resolve();
    };
    const step = (t: number): void => {
      if (done) return;
      const p = Math.min(1, (t - start) / ms);
      if (p >= 1) return finish();
      onFrame(p);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    window.setTimeout(finish, ms + 400);
  });

const faceFrom = (n: number): Die => ((n % 6) + 1) as Die;

const restartAnimation = (node: HTMLElement, cls: string): void => {
  node.classList.remove(cls);
  void node.offsetWidth; // force reflow so the CSS animation restarts
  node.classList.add(cls);
};

// the robber banner exists only while it plays: `hidden` at rest, so nothing is left invisible-but-present
dom.robber.addEventListener('animationend', () => {
  dom.robber.classList.remove('show');
  dom.robber.hidden = true;
});

const robberEffect = (): void => {
  dom.robber.hidden = false;
  restartAnimation(dom.robber, 'show');
  if (state.settings.sound) {
    void playRobber().then((err) => {
      if (err !== null) toast(err);
    });
  }
};

/** the tumble every device shows: `frame` draws the faces flying by, the stage lands when it ends */
const playRoll = async (frame: (p: number) => void): Promise<void> => {
  setState({ busy: true });
  dom.sum.innerHTML = '';
  dom.stage.classList.remove('landed');
  dom.stage.classList.add('rolling');
  await animate(ANIM_MS, frame);
  dom.stage.classList.remove('rolling');
  restartAnimation(dom.stage, 'landed');
};

const onRoll = async (): Promise<void> => {
  const game = state.game;
  if (state.busy || game === null || game.phase !== 'playing') return;

  let next: Game;
  try {
    next = rollNext(game, Date.now());
  } catch (e) {
    toast(`サイコロを振れませんでした: ${errorMessage(e)}`);
    return;
  }
  // persist immediately (a reload mid-animation must not reuse the counter), show after the animation;
  // viewers get it now so their dice tumble together with these
  const saved = saveGame(next);
  if (!saved.ok) toast(saved.error);
  landing = next;
  publish(next);

  const counter = game.history.nextCounter;
  const key = gameKey(game);
  const trace = rollTrace(key, counter);

  let lastFlip = -Infinity;
  await playRoll((p) => {
    const round = Math.min(254, Math.round(easeOutCubic(p) * 254));
    const snapshot = trace.snapshots[round] ?? null;
    dom.cipher.innerHTML = cipherViewHtml({ counter, round, snapshot, blocks: null });
    const now = performance.now();
    if (snapshot !== null && now - lastFlip > 70) {
      lastFlip = now;
      renderDice(faceFrom(snapshot.l1), faceFrom(snapshot.l2));
    }
  });

  landing = null;
  setState({ game: next, busy: false });
  const cur = currentRoll(next.history);
  if (cur !== undefined && sumOf(cur) === 7) robberEffect();
};

const stepHistory = (step: (h: Game['history']) => Game['history']): void => {
  const game = state.game;
  if (state.busy || game === null || game.phase !== 'playing') return;
  dom.robber.classList.remove('show'); // the 7 effect belongs to the roll that is being stepped away from
  dom.robber.hidden = true;
  commitGame({ ...game, history: step(game.history) });
};

const onUndo = (): void => stepHistory(undo);
const onRedo = (): void => stepHistory(redo);

const runCmd = (cmd: Cmd): void => {
  if (cmd === 'roll') void onRoll();
  else if (cmd === 'undo') onUndo();
  else onRedo();
};

/** a button or key press: done here, or on a viewer sent to the host, which does it and sends back the result */
const act = (cmd: Cmd): void => {
  const s = state.sync;
  if (s.role !== 'viewer') return runCmd(cmd);
  if (s.game === null || !canAct()) return;
  if (link?.send(cmdMessage(cmd, s.game)) !== true) toast('親機につながっていません');
};

/** mouse clicks drop focus so that a later Space press never re-activates the same button */
const onClick = (button: HTMLButtonElement, handler: () => void): void => {
  button.addEventListener('click', (e) => {
    if (e.detail > 0) button.blur();
    handler();
  });
};

onClick(dom.btnRoll, () => act('roll'));
onClick(dom.btnUndo, () => act('undo'));
onClick(dom.btnRedo, () => act('redo'));

const dialogOpen = (): boolean => document.querySelector('dialog[open]') !== null;

// ---------------------------------------------------------------------------
// ⋯ menu (irreversible game actions live here, away from the everyday buttons)

const menuOpen = (): boolean => !dom.menu.hidden;

const setMenu = (open: boolean): void => {
  dom.menu.hidden = !open;
  dom.btnMenu.setAttribute('aria-expanded', String(open));
  if (open) dom.menu.querySelector<HTMLButtonElement>('.menu-item:not(:disabled)')?.focus();
};

dom.btnMenu.addEventListener('click', (e) => {
  e.stopPropagation();
  setMenu(!menuOpen());
});
document.addEventListener('click', (e) => {
  if (menuOpen() && e.target instanceof Node && !dom.menu.contains(e.target)) setMenu(false);
});
dom.menu.addEventListener('click', (e) => {
  if (e.target instanceof HTMLElement && e.target.closest('.menu-item') !== null) setMenu(false);
});

document.addEventListener('keydown', (e) => {
  if (menuOpen()) {
    if (e.key === 'Escape') {
      setMenu(false);
      dom.btnMenu.focus();
    }
    return;
  }
  if (dialogOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  const cmd: Cmd | null =
    e.code === 'Space' ? 'roll' : e.key === 'ArrowLeft' ? 'undo' : e.key === 'ArrowRight' ? 'redo' : null;
  if (cmd === null) return;
  e.preventDefault();
  if (!e.repeat) act(cmd);
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && !dialogOpen() && !menuOpen()) e.preventDefault();
});

// ---------------------------------------------------------------------------
// setup (new game)

/** one row per player, in turn order: the name (shown) and the passphrase (hidden) */
const addPlayerRow = (): void => {
  const n = dom.wordFields.children.length;
  if (n >= MAX_PLAYERS) return;
  const row = document.createElement('div');
  const name = document.createElement('input');
  const word = document.createElement('input');
  row.className = 'player-row';
  name.type = 'text';
  name.name = 'name';
  name.maxLength = 12;
  name.autocomplete = 'off';
  name.placeholder = `プレイヤー${n + 1}`;
  name.setAttribute('aria-label', `プレイヤー${n + 1}の名前`);
  word.type = 'password';
  word.name = 'word';
  word.autocomplete = 'off';
  word.spellcheck = false;
  word.placeholder = '合言葉';
  word.setAttribute('aria-label', `プレイヤー${n + 1}の合言葉`);
  row.append(name, word);
  dom.wordFields.append(row);
  dom.btnAddWord.disabled = n + 1 >= MAX_PLAYERS;
};

const openSetup = (): void => {
  dom.wordFields.replaceChildren();
  for (let i = 0; i < INITIAL_PLAYERS; i++) addPlayerRow();
  dom.setupError.textContent = '';
  dom.btnStart.disabled = false;
  dom.btnSetupCancel.hidden = state.game === null;
  dom.dlgSetup.showModal();
  dom.wordFields.querySelector('input')?.focus();
};

dom.btnAddWord.addEventListener('click', () => {
  addPlayerRow();
  const names = dom.wordFields.querySelectorAll<HTMLInputElement>('input[name="name"]');
  names[names.length - 1]?.focus();
});

dom.btnSetupCancel.addEventListener('click', () => dom.dlgSetup.close());

// without a game the setup dialog must not be dismissed with Escape
dom.dlgSetup.addEventListener('cancel', (e) => {
  if (state.game === null) e.preventDefault();
});
// Chrome ignores that preventDefault until the page has had a user gesture: reopen instead
dom.dlgSetup.addEventListener('close', () => {
  if (state.game === null) dom.dlgSetup.showModal();
});

dom.setupForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const rows = Array.from(dom.wordFields.querySelectorAll('.player-row'), (row) => ({
    name: row.querySelector<HTMLInputElement>('input[name="name"]')?.value ?? '',
    word: row.querySelector<HTMLInputElement>('input[name="word"]')?.value ?? '',
  }));
  const words = normalizeWords(rows.map((r) => r.word));
  const players = playerNames(rows);
  dom.btnStart.disabled = true;
  dom.setupError.textContent = '';
  void (async () => {
    try {
      const game = await createGame(randomSalt(), words, players, Date.now());
      dom.dlgSetup.close();
      commitGame(game, { commitExpanded: null });
      toast(
        `鍵を生成しました（合言葉 ${words.length} 個）。右上のコミットメントを撮影・メモしておくと、終了後に検証できます。`,
        'info',
      );
    } catch (err) {
      dom.setupError.textContent = `鍵を生成できませんでした: ${errorMessage(err)}`;
      dom.btnStart.disabled = false;
    }
  })();
});

dom.btnNew.addEventListener('click', () => {
  const g = state.game;
  if (
    g !== null &&
    g.phase === 'playing' &&
    g.history.log.length > 0 &&
    !window.confirm(
      'このゲームの鍵はまだ公開していません。\n破棄して新しいゲームを始めますか？\n（公開して検証するには「ゲーム終了（鍵を公開）」を使います）',
    )
  ) {
    return;
  }
  openSetup();
});

dom.btnCommitToggle.addEventListener('click', () => {
  const g = state.game;
  const fresh = g !== null && g.history.log.length === 0 && g.phase === 'playing';
  setState({ commitExpanded: !(state.commitExpanded ?? fresh) });
});

// ---------------------------------------------------------------------------
// reveal & verify

const checkItem = (ok: boolean, text: string): HTMLLIElement => {
  const li = document.createElement('li');
  li.className = ok ? 'ok' : 'ng';
  li.textContent = text;
  return li;
};

/** `seen`: on a viewer, the game as it last saw it being played, to hold the revealed one against */
const openReveal = async (game: Game, seen: PublicGame | null = null): Promise<void> => {
  dom.rvKey.textContent = game.keyHex;
  dom.rvSalt.textContent = game.saltHex;
  dom.rvCommit.textContent = game.commitment;
  dom.rvWords.replaceChildren(
    ...(game.words.length === 0
      ? [document.createTextNode('（なし）')]
      : game.words.map((w, i) => {
          const pill = document.createElement('span');
          pill.className = 'word-pill';
          pill.textContent = `w${i + 1} = ${w}`;
          return pill;
        })),
  );
  const pending = document.createElement('li');
  pending.textContent = '検証中…';
  dom.revealChecks.replaceChildren(pending);
  if (!dom.dlgReveal.open) dom.dlgReveal.showModal();

  try {
    const r = await verifyGame(game);
    dom.revealChecks.replaceChildren(
      checkItem(r.keyDerivationOk, `合言葉と r から鍵 K を再計算 → ${r.keyDerivationOk ? '一致' : '不一致'}`),
      checkItem(
        r.commitmentOk,
        `公開された K から Com を再計算 → 開始時に表示した Com と${r.commitmentOk ? '一致' : '一致しません'}`,
      ),
      checkItem(
        r.mismatches.length === 0,
        r.mismatches.length === 0
          ? `全 ${r.checked} 投（取消を含む）を鍵から再計算 → すべて一致`
          : `全 ${r.checked} 投中 ${r.mismatches.length} 投が不一致（#${r.mismatches.map((c) => c + 1).join(', #')}）`,
      ),
      ...(seen === null || seen.createdAt !== game.createdAt
        ? []
        : [
            matchesSeen(seen, game)
              ? checkItem(true, `この端末がゲーム中に見ていた Com と ${seen.history.log.length} 投 → 公開された内容と一致`)
              : checkItem(false, 'この端末がゲーム中に見ていた Com か出目が、公開された内容と一致しません'),
          ]),
    );
  } catch (err) {
    dom.revealChecks.replaceChildren(checkItem(false, `検証できませんでした: ${errorMessage(err)}`));
  }
};

dom.btnReveal.addEventListener('click', () => {
  const shown = shownGame();
  if (state.sync.role === 'viewer') {
    if (shown !== null && isFullGame(shown)) void openReveal(shown, seenPlaying);
    return;
  }
  const g = state.game;
  if (g === null) return;
  if (g.phase === 'revealed') {
    void openReveal(g);
    return;
  }
  if (!window.confirm('鍵を公開してゲームを終了します。\n公開後はこのゲームでサイコロを振れません。よろしいですか？')) return;
  const next = reveal(g, Date.now());
  commitGame(next);
  void openReveal(next);
});

dom.btnExport.addEventListener('click', () => {
  const g = state.game;
  if (g === null) return;
  const blob = new Blob([exportGame(g)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  // 'sv' formats local time as "YYYY-MM-DD hh:mm:ss" (toISOString would be UTC)
  const stamp = new Date(g.createdAt).toLocaleString('sv').slice(0, 16).replace(/[: ]/g, '-');
  a.href = url;
  a.download = `katan-dice-${stamp}.json`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
});

dom.btnNewFromReveal.addEventListener('click', () => {
  dom.dlgReveal.close();
  openSetup();
});

// ---------------------------------------------------------------------------
// other devices: this device hosts (keeps the key), or views another device's game

const readIncoming = (text: string): Incoming | null => {
  try {
    return parseIncoming(text);
  } catch (e) {
    toast(errorMessage(e));
    return null;
  }
};

const startHosting = (room: RoomInfo): void => {
  link?.close();
  setState({ sync: { role: 'host', room, link: { kind: 'connecting' }, viewers: 0 } });
  link = openLink(roomUrl(SYNC_URL, room.id, room), {
    message: (text) => {
      const m = readIncoming(text);
      const s = state.sync;
      if (m === null || s.role !== 'host') return;
      if (m.t === 'peers') {
        setState({ sync: { ...s, viewers: m.viewers } });
        // a device just joined or came back: the state the relay kept carries an old clock, so send a fresh one
        publish(newestGame());
      }
      // a command made on an older state (double tap, two viewers at once) is dropped
      else if (m.t === 'cmd' && state.game !== null && m.seen === stateVersion(state.game)) runCmd(m.cmd);
    },
    status: (st) => {
      const s = state.sync;
      if (s.role !== 'host') return;
      if (st.kind === 'closed') {
        // another tab now hosts the same room: leave it to that tab
        const forgot = st.reason === 'replaced' ? null : saveRoom(null);
        if (forgot?.ok === false) toast(forgot.error);
        link = null;
        setState({ sync: { role: 'off' } });
        toast(CLOSED_TEXT[st.reason]);
        return;
      }
      setState({ sync: { ...s, link: st } });
      if (st.kind === 'open') publish(newestGame());
    },
  });
};

const joinUrl = (roomId: string): string => `${location.origin}${location.pathname}#join=${roomId}`;

const openLinkDialog = (): void => {
  if (state.sync.role !== 'host') {
    const room = loadRoom() ?? newRoom();
    const saved = saveRoom(room);
    if (!saved.ok) toast(saved.error);
    startHosting(room);
  }
  const s = state.sync;
  if (s.role !== 'host') return;
  const url = joinUrl(s.room.id);
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  // built from our own URL only; margin = the 4-module quiet zone scanners need
  dom.linkQr.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
  dom.linkUrl.value = url;
  dom.btnLinkShare.textContent = typeof navigator.share === 'function' ? 'リンクを送る' : 'リンクをコピー';
  dom.dlgLink.showModal();
};

dom.btnLink.addEventListener('click', openLinkDialog);

dom.btnLinkShare.addEventListener('click', () => {
  const url = dom.linkUrl.value;
  if (typeof navigator.share === 'function') {
    navigator.share({ title: 'KATAN Dice', url }).catch((e: unknown) => {
      if (!(e instanceof DOMException && e.name === 'AbortError')) toast(`リンクを送れませんでした: ${errorMessage(e)}`);
    });
    return;
  }
  navigator.clipboard.writeText(url).then(
    () => toast('リンクをコピーしました', 'info'),
    (e: unknown) => toast(`コピーできませんでした: ${errorMessage(e)}`),
  );
});

dom.btnLinkEnd.addEventListener('click', () => {
  if (!window.confirm('つなぐのをやめます。つないでいる端末には、もう盤面が届きません。よろしいですか？')) return;
  link?.send(END_MESSAGE);
  link?.close();
  link = null;
  const saved = saveRoom(null);
  if (!saved.ok) toast(saved.error);
  dom.dlgLink.close();
  setState({ sync: { role: 'off' } });
});

/** the host's game as this viewer last saw it being played: the reveal is checked against it */
let seenPlaying: PublicGame | null = null;

/** the newest state from the host; one that arrives mid-tumble waits for the dice to land */
let latest: { readonly game: PublicGame; readonly offset: number } | null = null;
let tumbling = false;

const receiveState = async (game: PublicGame, offset: number): Promise<void> => {
  latest = { game, offset };
  const s = state.sync;
  if (tumbling || s.role !== 'viewer') return;
  const prev = s.game;
  const rolled = prev !== null && prev.createdAt === game.createdAt && game.history.nextCounter > prev.history.nextCounter;
  if (rolled) {
    tumbling = true;
    let lastFlip = -Infinity;
    // random faces: the real ones come from the cipher, whose key stays on the host
    await playRoll(() => {
      const now = performance.now();
      if (now - lastFlip <= 70) return;
      lastFlip = now;
      renderDice(faceFrom(Math.floor(Math.random() * 6)), faceFrom(Math.floor(Math.random() * 6)));
    });
    tumbling = false;
  }
  const after = state.sync;
  const next = latest;
  latest = null;
  if (after.role !== 'viewer' || next === null) return;
  setState({ busy: false, sync: { ...after, game: next.game, offset: next.offset } });
  if (next.game.phase === 'playing') seenPlaying = next.game;
  const cur = currentRoll(next.game.history);
  if (rolled && cur !== undefined && sumOf(cur) === 7) robberEffect();
  // the host revealed the key: everyone sees the verification
  if (prev?.phase === 'playing' && isFullGame(next.game) && next.game.phase === 'revealed') void openReveal(next.game, seenPlaying);
};

const startViewing = (roomId: string): void => {
  state = { ...state, sync: { role: 'viewer', link: { kind: 'connecting' }, hostOnline: false, game: null, offset: 0 } };
  link = openLink(roomUrl(SYNC_URL, roomId), {
    message: (text) => {
      const m = readIncoming(text);
      const s = state.sync;
      if (m === null || s.role !== 'viewer') return;
      if (m.t === 'peers') setState({ sync: { ...s, hostOnline: m.host } });
      else if (m.t === 'state') void receiveState(m.game, m.now - Date.now());
    },
    status: (st) => {
      const s = state.sync;
      if (s.role !== 'viewer') return;
      // the room is gone for good: clear the board rather than leave its clocks running
      setState({ sync: { ...s, link: st, game: st.kind === 'closed' ? null : s.game } });
      if (st.kind === 'closed') toast(CLOSED_TEXT[st.reason]);
    },
  });
};

dom.syncStatus.addEventListener('click', () => {
  if (state.sync.role === 'host') {
    openLinkDialog();
    return;
  }
  if (!window.confirm('親機から切断して、この端末のゲームに戻りますか？')) return;
  link?.close();
  history.replaceState(null, '', location.pathname);
  location.reload();
});

// ---------------------------------------------------------------------------
// settings

const prefersLight = window.matchMedia('(prefers-color-scheme: light)');

const applyTheme = (theme: ThemeSetting): void => {
  document.documentElement.dataset.theme = resolveTheme(theme, prefersLight.matches);
};

prefersLight.addEventListener('change', () => applyTheme(state.settings.theme));

const applySettings = (settings: Settings): void => {
  const saved = saveSettings(settings);
  if (!saved.ok) toast(saved.error);
  applyTheme(settings.theme);
  setState({ settings });
};

dom.btnSettings.addEventListener('click', () => {
  const s = state.settings;
  dom.dlgSettings.querySelectorAll<HTMLInputElement>('input[name="diceColor"]').forEach((r) => {
    r.checked = r.value === s.diceColor;
  });
  dom.dlgSettings.querySelectorAll<HTMLInputElement>('input[name="theme"]').forEach((r) => {
    r.checked = r.value === s.theme;
  });
  dom.setThink.value = String(s.thinkSeconds);
  dom.setSound.checked = s.sound;
  dom.dlgSettings.showModal();
});

dom.dlgSettings.querySelectorAll<HTMLInputElement>('input[name="theme"]').forEach((radio) =>
  radio.addEventListener('change', () => {
    if (isThemeSetting(radio.value)) applySettings({ ...state.settings, theme: radio.value });
  }),
);

dom.dlgSettings.querySelectorAll<HTMLInputElement>('input[name="diceColor"]').forEach((radio) =>
  radio.addEventListener('change', () => {
    if (isDiceColor(radio.value)) applySettings({ ...state.settings, diceColor: radio.value });
  }),
);

dom.setThink.addEventListener('change', () => {
  const v = Number(dom.setThink.value);
  if (isThinkSeconds(v)) {
    applySettings({ ...state.settings, thinkSeconds: v });
  } else {
    toast('長考の目安は 10〜3600 秒の整数で指定してください');
    dom.setThink.value = String(state.settings.thinkSeconds);
  }
});

dom.setSound.addEventListener('change', () => applySettings({ ...state.settings, sound: dom.setSound.checked }));

// ---------------------------------------------------------------------------
// boot

const joinId = joinIdFromHash(location.hash);
if (joinId !== null && SYNC_URL === '') toast('このページでは、ほかの端末とつなぐ機能を使えません');
const viewing = joinId !== null && SYNC_URL !== '';
// a join link opened in a tab that already shows the app only changes the hash: start over as a viewer
window.addEventListener('hashchange', () => {
  if (joinIdFromHash(location.hash) !== joinId) location.reload();
});

if (viewing) {
  // this device's own saved game is left as it is, for when it disconnects
  startViewing(joinId);
} else {
  const loaded = loadGame();
  if (!loaded.ok) toast(`${loaded.error}。新しいゲームを始めてください。`);
  state = { ...state, game: loaded.ok ? loaded.value : null };
  // another tab of this site rolled or started a game: adopt it, so a counter is never rolled twice
  window.addEventListener('storage', (e) => {
    if (e.key !== GAME_KEY) return;
    const r = loadGame();
    if (!r.ok) {
      toast(r.error);
      return;
    }
    setState({ game: r.value });
    publish(r.value);
  });
}
applyTheme(state.settings.theme);
render();
window.setInterval(updateTimer, 250);
startWakeLock((wake) => {
  // no longer on screen, so keep the reason where a developer can find it
  if (wake.kind === 'error') console.warn(`スリープ防止を使えません: ${wake.message}`);
  setState({ wake });
});
if (!viewing) {
  // a reload rejoins the room this device was hosting
  const room = SYNC_URL === '' ? null : loadRoom();
  if (room !== null) startHosting(room);
  if (state.game === null) openSetup();
}
