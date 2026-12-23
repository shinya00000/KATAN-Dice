// A WebSocket to the relay that reconnects by itself, until the relay says the room is over for this device.

export type CloseReason = 'replaced' | 'forbidden' | 'no-room' | 'ended';

export type LinkStatus =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'open' }
  | { readonly kind: 'retrying' }
  | { readonly kind: 'closed'; readonly reason: CloseReason };

/** the relay's own close codes (worker/src/index.ts) */
const REASONS: Readonly<Record<number, CloseReason>> = { 4000: 'replaced', 4003: 'forbidden', 4004: 'no-room', 4010: 'ended' };

const PING_MS = 25_000;
/** no answer to a ping this long after: the connection died silently (phone asleep, network switched) */
const PONG_WAIT_MS = 10_000;
const MAX_RETRY_MS = 15_000;

export interface Link {
  /** false when not connected: nothing is queued */
  readonly send: (text: string) => boolean;
  /** closes for good */
  readonly close: () => void;
}

export const openLink = (
  url: string,
  on: { readonly message: (text: string) => void; readonly status: (s: LinkStatus) => void },
): Link => {
  let ws: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let retryTimer: number | undefined;
  let pingTimer: number | undefined;
  let pongTimer: number | undefined;

  const clearTimers = (): void => {
    window.clearTimeout(retryTimer);
    window.clearInterval(pingTimer);
    window.clearTimeout(pongTimer);
  };

  const connect = (): void => {
    clearTimers();
    on.status({ kind: 'connecting' });
    const socket = new WebSocket(url);
    ws = socket;
    socket.addEventListener('open', () => {
      attempt = 0;
      on.status({ kind: 'open' });
      pingTimer = window.setInterval(() => {
        socket.send('ping');
        pongTimer = window.setTimeout(() => socket.close(), PONG_WAIT_MS);
      }, PING_MS);
    });
    socket.addEventListener('message', (e: MessageEvent<unknown>) => {
      window.clearTimeout(pongTimer);
      if (typeof e.data === 'string' && e.data !== 'pong') on.message(e.data);
    });
    socket.addEventListener('close', (e) => {
      if (ws !== socket) return;
      clearTimers();
      ws = null;
      if (stopped) return;
      const reason = REASONS[e.code];
      if (reason !== undefined) {
        stopped = true;
        on.status({ kind: 'closed', reason });
        return;
      }
      attempt += 1;
      on.status({ kind: 'retrying' });
      retryTimer = window.setTimeout(connect, Math.min(MAX_RETRY_MS, 1000 * 2 ** (attempt - 1)));
    });
  };

  // back from sleep or another app: try at once instead of waiting out the backoff
  const onVisible = (): void => {
    if (!stopped && ws === null && document.visibilityState === 'visible') connect();
  };
  document.addEventListener('visibilitychange', onVisible);
  connect();

  return {
    send: (text) => {
      if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(text);
      return true;
    },
    close: () => {
      stopped = true;
      clearTimers();
      document.removeEventListener('visibilitychange', onVisible);
      ws?.close(1000);
      ws = null;
    },
  };
};
