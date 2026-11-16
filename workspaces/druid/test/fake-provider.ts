import type { ProviderFactory } from '@leyyo/core';
import {
  HttpClientProvider,
  HttpClientSetup,
  type HttpClientReply,
  type HttpClientRequest,
  type HttpClientSetupOptions,
} from '@leyyo/http';

/**
 * An HTTP client provider that answers what the test gives it and keeps the requests; the tests
 * of the HTTP drivers (Druid, Pinot) share it.
 */
export class FakeProvider extends HttpClientProvider<undefined> {
  readonly native = undefined;
  /** The requests that were sent, a streamed body read whole. */
  readonly sent: (HttpClientRequest & { readonly body?: Uint8Array })[] = [];
  /**
   * The answers to give, in order; `raw` is sent as it is, else `body` as JSON. `hang` never
   * answers: the request fails only when its signal aborts, as a server that works on.
   */
  readonly replies: { status: number; body?: unknown; raw?: string; hang?: boolean }[] = [];
  private readonly _defaultBody: unknown;

  /** The setup of the fake; `defaultBody` answers (200) when the test gave no reply. */
  static create(defaultBody: unknown): HttpClientSetup<FakeProvider> {
    const factory: ProviderFactory<FakeProvider, HttpClientSetupOptions> = (o, n) =>
      new FakeProvider(n, o, defaultBody);
    return new HttpClientSetup(undefined, factory);
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<HttpClientSetupOptions>,
    defaultBody: unknown,
  ) {
    super('fake', name, options.client);
    this._defaultBody = defaultBody;
  }

  async send(request: HttpClientRequest): Promise<HttpClientReply> {
    this.sent.push(await this.wholeBody(request));
    const reply = this.replies.shift() ?? { status: 200, body: this._defaultBody };
    if (reply.hang === true) {
      const { signal } = request;
      await new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(this.failure(signal.reason, request, { isTimeout: false }));
        });
      });
    }
    return {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(reply.raw ?? JSON.stringify(reply.body)),
    };
  }

  /** The JSON body of a request that was sent. */
  requestBodyOf(index: number): unknown {
    const body = this.sent[index]?.body;
    return body === undefined ? undefined : JSON.parse(new TextDecoder().decode(body));
  }
}
