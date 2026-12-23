/** The relay that `wrangler deploy` printed (wss://…workers.dev). Empty: sync is not set up yet and stays hidden. */
const DEPLOYED = 'wss://katan-dice-sync.shinya00000.workers.dev';

/** local dev talks to `wrangler dev` on the same host as the page (the iOS simulator reaches it as [::1]) */
export const SYNC_URL: string = import.meta.env.DEV ? `ws://${location.hostname}:8787` : DEPLOYED;
