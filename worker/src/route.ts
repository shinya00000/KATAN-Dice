// What the relay does with a connection or a message, decided without sockets or storage (so it can be tested in node).

export type Role = 'host' | 'viewer';

/** close codes 4000–4999 are ours: the page stops reconnecting on these and says why */
export const CLOSE = {
  /** another tab of the host took over */
  replaced: 4000,
  /** wrong host token */
  forbidden: 4003,
  /** no host ever opened this room, or it was ended / expired */
  'no-room': 4004,
  /** the host closed the room */
  ended: 4010,
} as const;
export type CloseReason = keyof typeof CLOSE;

/** a whole game with a few hundred rolls is ~40 KB: anything far larger is not ours */
export const MAX_MESSAGE_CHARS = 128 * 1024;

/** 16 random bytes in base64url, for both the room id and the host token */
export const isRoomId = (v: string): boolean => /^[A-Za-z0-9_-]{22}$/.test(v);
export const isToken = isRoomId;

/** the deployed page, plus local dev servers on any port */
export const isAllowedOrigin = (origin: string | null, deployed: readonly string[]): boolean =>
  origin !== null &&
  (deployed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin));

export type Route =
  /** keep as the room's latest state and pass to every viewer */
  | { readonly kind: 'state'; readonly text: string }
  /** pass to the host */
  | { readonly kind: 'cmd'; readonly text: string }
  /** the host closed the room */
  | { readonly kind: 'end' }
  | { readonly kind: 'drop' };

const typeOf = (text: string): unknown => {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && 't' in v ? v.t : undefined;
  } catch {
    return undefined; // not JSON: dropped by the caller like any other unknown message
  }
};

/** Only the host may change the state or close the room; a viewer may only ask the host to act. */
export const route = (role: Role, message: string | ArrayBuffer): Route => {
  if (typeof message !== 'string' || message.length > MAX_MESSAGE_CHARS) return { kind: 'drop' };
  const t = typeOf(message);
  if (role === 'host' && t === 'state') return { kind: 'state', text: message };
  if (role === 'host' && t === 'end') return { kind: 'end' };
  if (role === 'viewer' && t === 'cmd') return { kind: 'cmd', text: message };
  return { kind: 'drop' };
};
