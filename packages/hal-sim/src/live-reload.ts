export const LIVE_RELOAD_PATH = "/.panio/reload";

const EVENT_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache" };
/** Until a page connects again after a restart of the app. */
const RETRY_MS = 300;

type Client = ReadableStreamDefaultController<Uint8Array>;

/** Makes open pages load again once there is another version of them. */
export class LiveReload {
  readonly #clients = new Set<Client>();
  #version = 0;

  announce(version: number): void {
    this.#version = version;
    for (const client of this.#clients) {
      client.enqueue(this.#event());
    }
  }

  /** Says which version there is, now and after each change. */
  connect({ signal }: Request): Response {
    let leave: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (client) => {
        this.#clients.add(client);
        client.enqueue(this.#event());
        leave = () => this.#clients.delete(client);
        signal.addEventListener("abort", leave, { once: true });
      },
      cancel: () => leave?.(),
    });
    return new Response(body, { headers: EVENT_HEADERS });
  }

  /** Browsers also run a script that comes after the end of a page. */
  extend(page: Uint8Array): Uint8Array<ArrayBuffer> {
    const reload = `if (data !== "${this.#version}") location.reload();`;
    const source = `new EventSource("${LIVE_RELOAD_PATH}")`;
    const script = `<script>${source}.onmessage = ({ data }) => { ${reload} };</script>`;
    return Buffer.concat([page, new TextEncoder().encode(script)]);
  }

  #event(): Uint8Array {
    return new TextEncoder().encode(`retry: ${RETRY_MS}\ndata: ${this.#version}\n\n`);
  }
}
