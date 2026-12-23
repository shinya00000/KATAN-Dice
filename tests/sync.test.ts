import { describe, expect, it } from 'vitest';
import { isAllowedOrigin, route } from '../worker/src/route';
import { createGame, matchesSeen, publicView, reveal, rollNext } from '../src/core/game';
import { undo } from '../src/core/history';
import { cmdMessage, joinIdFromHash, newRoom, parseIncoming, parseRoom, stateMessage, stateVersion } from '../src/sync/protocol';

const SALT = new Uint8Array(16).map((_, i) => i * 7 + 1);
const ROOM = 'AbCdEfGhIjKlMnOpQrStUv';

describe('relay routing', () => {
  it('lets only the host set the state or end the room, and only viewers send commands', () => {
    const state = JSON.stringify({ t: 'state' });
    const cmd = JSON.stringify({ t: 'cmd' });
    const end = JSON.stringify({ t: 'end' });
    expect(route('host', state)).toEqual({ kind: 'state', text: state });
    expect(route('host', end)).toEqual({ kind: 'end' });
    expect(route('viewer', cmd)).toEqual({ kind: 'cmd', text: cmd });
    expect(route('viewer', state).kind).toBe('drop');
    expect(route('viewer', end).kind).toBe('drop');
    expect(route('host', cmd).kind).toBe('drop');
    expect(route('host', 'not json').kind).toBe('drop');
    expect(route('host', new ArrayBuffer(4)).kind).toBe('drop');
    expect(route('host', JSON.stringify({ t: 'state', pad: 'x'.repeat(200_000) })).kind).toBe('drop');
  });

  it('accepts the deployed page and local dev servers only', () => {
    const deployed = ['https://shinya00000.github.io'];
    expect(isAllowedOrigin('https://shinya00000.github.io', deployed)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5179', deployed)).toBe(true);
    expect(isAllowedOrigin('http://[::1]:5179', deployed)).toBe(true);
    expect(isAllowedOrigin('https://evil.example', deployed)).toBe(false);
    expect(isAllowedOrigin('http://localhost.evil.example', deployed)).toBe(false);
    expect(isAllowedOrigin(null, deployed)).toBe(false);
  });
});

describe('sync messages', () => {
  it('never sends the key or the passphrases before the reveal, and does after it', async () => {
    const g = rollNext(await createGame(SALT, ['brick', 'wool'], ['A', 'B'], 0), 1000);
    const text = stateMessage(g, 5000);
    expect(text).not.toContain(g.keyHex);
    expect(text).not.toContain(g.saltHex);
    expect(text).not.toContain('brick');
    const got = parseIncoming(text);
    expect(got).toMatchObject({ t: 'state', now: 5000, game: { players: ['A', 'B'], history: g.history } });
    expect(got.t === 'state' && 'keyHex' in got.game).toBe(false);

    const revealed = parseIncoming(stateMessage(reveal(g, 2000), 6000));
    expect(revealed.t === 'state' && 'keyHex' in revealed.game && revealed.game.keyHex).toBe(g.keyHex);
  });

  it('holds the revealed game against the one a viewer saw being played', async () => {
    const g = rollNext(rollNext(await createGame(SALT, ['brick'], [], 0), 1000), 2000);
    const seen = publicView(g);
    expect(matchesSeen(seen, reveal(rollNext(g, 3000), 4000))).toBe(true);
    // a host that starts over with another key and Com, or drops a roll, is caught
    const other = rollNext(rollNext(await createGame(SALT, ['wool'], [], 0), 1000), 2000);
    expect(matchesSeen(seen, reveal(other, 4000))).toBe(false);
    expect(matchesSeen(seen, { ...reveal(g, 4000), commitment: other.commitment })).toBe(false);
    const dropped = { ...g.history, log: g.history.log.slice(1) };
    expect(matchesSeen(seen, { ...reveal(g, 4000), history: dropped })).toBe(false);
  });

  it('marks a command stale once the state it was made on has changed', async () => {
    const g = rollNext(await createGame(SALT, [], [], 0), 1000);
    const sent = parseIncoming(cmdMessage('undo', g));
    expect(sent).toEqual({ t: 'cmd', cmd: 'undo', seen: stateVersion(g) });
    expect(stateVersion({ ...g, history: undo(g.history) })).not.toBe(stateVersion(g));
    expect(() => parseIncoming(JSON.stringify({ t: 'cmd', cmd: 'reveal', seen: '' }))).toThrow(/cmd/);
    expect(() => parseIncoming('{')).toThrow(/同期メッセージ/);
  });

  it('reads room ids from the join link and drops malformed saved rooms', () => {
    expect(joinIdFromHash(`#join=${ROOM}`)).toBe(ROOM);
    expect(joinIdFromHash('#join=short')).toBeNull();
    expect(joinIdFromHash('')).toBeNull();
    const room = newRoom();
    expect(parseRoom(JSON.parse(JSON.stringify(room)))).toEqual(room);
    expect(parseRoom({ id: room.id })).toBeNull();
  });
});
