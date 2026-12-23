import { DurableObject } from 'cloudflare:workers';
import { isAllowedOrigin, isRoomId, isToken, route, type Role } from './route';

/** a room nobody has used for a day is deleted */
const IDLE_MS = 24 * 60 * 60 * 1000;

// close codes 4000–4999 are ours; the page stops reconnecting on them
const CLOSE_REPLACED = 4000; // another tab of the host took over
const CLOSE_FORBIDDEN = 4003; // wrong host token
const CLOSE_NO_ROOM = 4004; // no host ever opened this room, or it was ended / expired
const CLOSE_ENDED = 4010; // the host closed the room

const isOpen = (ws: WebSocket): boolean => ws.readyState === WebSocket.READY_STATE_OPEN;

/**
 * Refuses with one of our close codes. A refused upgrade only shows up in the browser as "failed", so the socket is
 * accepted and closed at once; plainly accepted, since one closed before the room takes it in never finishes closing.
 */
const refuse = (code: number, reason: string): Response => {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
};

/**
 * One game room. The host (the device that holds the key) sends the public game state;
 * viewers receive it and may only send commands, which go to the host.
 */
export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // answered by the runtime without waking the object: keeps idle connections cheap
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const role: Role = url.searchParams.get('role') === 'host' ? 'host' : 'viewer';
    const token = await this.ctx.storage.get<string>('token');
    const given = url.searchParams.get('token') ?? '';
    if (role === 'host' && (!isToken(given) || (token !== undefined && token !== given))) {
      return refuse(CLOSE_FORBIDDEN, 'forbidden');
    }
    if (role === 'viewer' && token === undefined) return refuse(CLOSE_NO_ROOM, 'no room');

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [role]);
    if (role === 'host') {
      if (token === undefined) await this.ctx.storage.put('token', given);
      for (const old of this.ctx.getWebSockets('host')) if (old !== server) old.close(CLOSE_REPLACED, 'replaced');
    } else {
      const state = await this.ctx.storage.get<string>('state');
      if (state !== undefined) server.send(state);
    }

    await this.touch();
    this.broadcastPeers();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const r = route(this.ctx.getTags(ws)[0] === 'host' ? 'host' : 'viewer', message);
    switch (r.kind) {
      case 'state':
        await this.ctx.storage.put('state', r.text);
        this.send('viewer', r.text);
        break;
      case 'cmd':
        this.send('host', r.text);
        break;
      case 'end':
        await this.end();
        return;
      case 'drop':
        return;
    }
    await this.touch();
  }

  override webSocketClose(ws: WebSocket): void {
    // complete the closing handshake; the socket may already be gone, which leaves nothing to do
    if (ws.readyState !== WebSocket.READY_STATE_CLOSED) ws.close(1000, 'bye');
    this.broadcastPeers(ws);
  }

  override async alarm(): Promise<void> {
    await this.end();
  }

  private async end(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) if (isOpen(ws)) ws.close(CLOSE_ENDED, 'ended');
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private touch(): Promise<void> {
    return this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
  }

  private send(tag: Role, text: string): void {
    for (const ws of this.ctx.getWebSockets(tag)) if (isOpen(ws)) ws.send(text);
  }

  /** tells everyone whether the host is there and how many viewers are */
  private broadcastPeers(leaving?: WebSocket): void {
    const live = (tag: Role): WebSocket[] => this.ctx.getWebSockets(tag).filter((ws) => ws !== leaving && isOpen(ws));
    const text = JSON.stringify({ t: 'peers', host: live('host').length > 0, viewers: live('viewer').length });
    for (const ws of [...live('host'), ...live('viewer')]) ws.send(text);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const id = /^\/room\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
    if (id === undefined || !isRoomId(id)) return new Response('not found', { status: 404 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
    if (!isAllowedOrigin(request.headers.get('Origin'), env.ALLOWED_ORIGINS.split(','))) {
      return new Response('origin not allowed', { status: 403 });
    }
    return env.ROOMS.get(env.ROOMS.idFromName(id)).fetch(request);
  },
} satisfies ExportedHandler<Env>;
