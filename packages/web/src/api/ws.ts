import { EVENTS_BEARER_PREFIX, EVENTS_PATH, EVENTS_PROTOCOL, ServerEventSchema } from '@dit/shared';
import type { EventHandlers, EventStream } from './client.js';

const RETRY_MS = [500, 1000, 2000, 4000];

/** WebSocket event stream with bearer subprotocol auth and capped back-off reconnects. */
export class WsEventStream implements EventStream {
  constructor(
    private readonly token: string,
    private readonly url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${EVENTS_PATH}`,
  ) {}

  connect(handlers: EventHandlers): () => void {
    let ws: WebSocket | null = null;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const open = () => {
      handlers.onState('connecting');
      ws = new WebSocket(this.url, [EVENTS_PROTOCOL, EVENTS_BEARER_PREFIX + this.token]);
      ws.onopen = () => {
        attempt = 0;
        handlers.onState('open');
      };
      ws.onmessage = (msg: MessageEvent<string>) => {
        let data: unknown;
        try {
          data = JSON.parse(msg.data);
        } catch {
          return;
        }
        const parsed = ServerEventSchema.safeParse(data);
        if (parsed.success) handlers.onEvent(parsed.data);
        else console.warn('Dropped event that does not match the contract', parsed.error.issues[0]);
      };
      ws.onclose = () => {
        ws = null;
        if (disposed) return;
        handlers.onState('closed');
        const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)] ?? 4000;
        attempt += 1;
        timer = setTimeout(open, delay);
      };
    };
    open();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }
}
