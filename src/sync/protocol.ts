// Messages between the host (the device with the key), the relay and the viewers.

import { isRoomId } from '../../worker/src/route';
import { parseGame, parsePublicGame, publicView, type Game, type PublicGame } from '../core/game';
import { activeRolls } from '../core/history';
import { isRecord } from '../core/settings';

export type Cmd = 'roll' | 'undo' | 'redo';
const isCmd = (v: unknown): v is Cmd => v === 'roll' || v === 'undo' || v === 'redo';

/** what the relay passes on; each side ignores the kinds that are not meant for it */
export type Incoming =
  /** host → viewers: `now` is the host's clock, so viewers can time turns on it */
  | { readonly t: 'state'; readonly game: PublicGame; readonly now: number }
  /** viewer → host */
  | { readonly t: 'cmd'; readonly cmd: Cmd; readonly seen: string }
  /** relay → everyone */
  | { readonly t: 'peers'; readonly host: boolean; readonly viewers: number };

export class SyncMessageError extends Error {
  constructor(message: string) {
    super(`同期メッセージを読めません: ${message}`);
    this.name = 'SyncMessageError';
  }
}

/** The state a viewer acted on: the host ignores a command made on an older one (a double tap, two viewers at once). */
export const stateVersion = (g: PublicGame): string =>
  `${g.createdAt}:${g.history.log.length}:${activeRolls(g.history).length}`;

export const stateMessage = (g: Game, now: number): string => JSON.stringify({ t: 'state', game: publicView(g), now });
export const cmdMessage = (cmd: Cmd, seenOn: PublicGame): string =>
  JSON.stringify({ t: 'cmd', cmd, seen: stateVersion(seenOn) });
export const END_MESSAGE = JSON.stringify({ t: 'end' });

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export const parseIncoming = (text: string): Incoming => {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new SyncMessageError(e instanceof Error ? e.message : String(e));
  }
  if (!isRecord(v)) throw new SyncMessageError('オブジェクトではありません');
  switch (v['t']) {
    case 'state': {
      const now = v['now'];
      if (typeof now !== 'number' || !Number.isFinite(now)) throw new SyncMessageError('now が数値ではありません');
      const raw = v['game'];
      // the key and passphrases travel only once revealed; before that they are never read even if present
      const game = isRecord(raw) && raw['phase'] === 'revealed' ? parseGame(raw) : parsePublicGame(raw);
      return { t: 'state', game, now };
    }
    case 'cmd': {
      const { cmd, seen } = v;
      if (!isCmd(cmd) || typeof seen !== 'string') throw new SyncMessageError('cmd が不正です');
      return { t: 'cmd', cmd, seen };
    }
    case 'peers': {
      const { host, viewers } = v;
      if (typeof host !== 'boolean' || !isCount(viewers)) throw new SyncMessageError('peers が不正です');
      return { t: 'peers', host, viewers };
    }
  }
  throw new SyncMessageError(`未知の種類です（${String(v['t'])}）`);
};

// ---------------------------------------------------------------------------
// rooms

export interface RoomInfo {
  readonly id: string;
  /** proves to the relay that this device is the host; never leaves this device otherwise */
  readonly token: string;
}

const randomId = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export const newRoom = (): RoomInfo => ({ id: randomId(), token: randomId() });

/** a stale or hand-edited entry is treated as no room */
export const parseRoom = (v: unknown): RoomInfo | null => {
  if (!isRecord(v)) return null;
  const { id, token } = v;
  return typeof id === 'string' && typeof token === 'string' && isRoomId(id) && isRoomId(token) ? { id, token } : null;
};

export const joinIdFromHash = (hash: string): string | null => {
  const id = /^#join=(.+)$/.exec(hash)?.[1];
  return id !== undefined && isRoomId(id) ? id : null;
};

export const roomUrl = (base: string, roomId: string, host?: RoomInfo): string =>
  host === undefined
    ? `${base}/room/${roomId}?role=viewer`
    : `${base}/room/${roomId}?role=host&token=${host.token}`;
