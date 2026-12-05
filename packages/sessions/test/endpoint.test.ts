// The request handler of an endpoint with a session object, given requests
// of the test's own: which route a path takes, and what it logs. A request that reaches the VM
// without the protocol's content type is refused with 415 before anything
// runs, which tells an invocation from discovery here; the runtime's own
// requests are in packages/e2e/test/endpoint.test.ts.
import * as crypto from 'node:crypto';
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

/** A `publickeyv1_` key of a key pair of the test's: nothing the test sends is signed by it. */
function identityKey(): string {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url');
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const b of raw) n = n * 256n + BigInt(b);
  let out = '';
  for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)]! + out;
  for (const b of raw) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return `publickeyv1_${out}`;
}

/** A header no line may quote. */
const SECRET = { 'x-secret': 'header-sentinel' };

/** An endpoint's handler, and the package's lines of its logger as `<level> <message>` (the SDK has lines of its own). */
function logged(signed: boolean) {
  const lines: string[] = [];
  let endpoint = restate.endpoint().setLogger((meta, message) => {
    if (String(message).startsWith('@restatedev/sessions:')) lines.push(`${meta.level} ${String(message)}`);
  });
  if (signed) endpoint = endpoint.withIdentityV1(identityKey());
  return { handler: endpoint.bind(routed).handler(), lines };
}

describe('what an endpoint with a session object logs, through its logger', () => {
  it('a request whose signature does not verify: refused with 401, and a line that names its path', async () => {
    const { handler, lines } = logged(true);
    expect((await answer(handler, '/invoke/Routed/other', SECRET)).status).toBe(401);
    expect((await answer(handler, '/discover', { accept: MANIFEST_V6, ...SECRET })).status).toBe(401);
    expect(lines).toEqual([
      'warn @restatedev/sessions: refused a request for /invoke/Routed/other: its signature does not verify (401)',
      'warn @restatedev/sessions: refused a request for /discover: its signature does not verify (401)',
    ]);
  });

  it('a request on another protocol: refused with 415, and a line', async () => {
    const { handler, lines } = logged(false);
    expect(
      (await answer(handler, '/invoke/Routed/other', { 'content-type': 'application/json', ...SECRET })).status,
    ).toBe(415);
    expect(lines).toEqual([
      'warn @restatedev/sessions: Routed/other: answered 415: the request is not on the explicit recovery protocol, version 1',
    ]);
  });

  it('an invocation that cannot be served: a fixed text in the 500, the reason in the log', async () => {
    const { handler, lines } = logged(false);
    expect(await answer(handler, '/invoke/Routed/nosuch', SECRET)).toEqual({
      status: 500,
      body: '@restatedev/sessions: the invocation could not be served',
    });
    expect(lines).toEqual([
      'error @restatedev/sessions: Routed/nosuch: could not be served: Routed/nosuch is no handler or view of a session object',
    ]);
    expect(lines.join('\n')).not.toContain('header-sentinel');
  });
});
