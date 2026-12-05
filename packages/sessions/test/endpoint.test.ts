// The request handler of an endpoint with a session object, given requests
// of the test's own: which route a path takes. A request that reaches the VM
// without the protocol's content type is refused with 415 before anything
// runs, which tells an invocation from discovery here; the runtime's own
// requests are in packages/e2e/test/endpoint.test.ts.
import { describe, expect, it } from 'vitest';
import * as restate from '../src/index.ts';

const MANIFEST_V6 = 'application/vnd.restate.endpointmanifest.v6+json';

const routed = restate.sessionObject({
  name: 'Routed',
  handlers: { discover: async () => 'invoked', other: async () => 'invoked' },
});

/** The status and body `handler` answers a request for `path` with `headers`. */
async function answer(
  handler: (request: never, response: never) => void,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    let status = 0;
    const chunks: string[] = [];
    const request = {
      url: path,
      headers,
      httpVersionMajor: 2,
      async *[Symbol.asyncIterator]() {},
    };
    const response = {
      headersSent: false,
      writeHead(code: number) {
        status = code;
        this.headersSent = true;
      },
      write(chunk: string | Uint8Array) {
        chunks.push(String(chunk));
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) chunks.push(String(chunk));
        resolve({ status, body: chunks.join('') });
      },
    };
    handler(request as never, response as never);
  });
}

describe('the routes of an endpoint with a session object', () => {
  const handler = restate.endpoint().bind(routed).handler();

  it('[S-38] a handler named discover is invoked, as the SDK routes it, not answered with the manifest', async () => {
    expect((await answer(handler, '/invoke/Routed/discover')).status).toBe(415);
    expect((await answer(handler, '/invoke/Routed/other')).status).toBe(415);
  });

  it('[S-38] discovery is answered at /discover, behind a prefix too', async () => {
    for (const path of ['/discover', '/pfx/discover']) {
      const { status, body } = await answer(handler, path, { accept: MANIFEST_V6 });
      expect(status).toBe(200);
      expect(JSON.parse(body)).toMatchObject({ services: [{ name: 'Routed' }] });
    }
  });
});
