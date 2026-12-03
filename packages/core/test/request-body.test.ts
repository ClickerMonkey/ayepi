/**
 * Request bodies the server cannot read are client errors: malformed JSON, a body that is not
 * multipart on a file endpoint, a bad NDJSON item, an empty body. Each answers `400` with the
 * standard envelope and a plain message (never the parser's), and each is raised inside the
 * middleware chain so wrapping middleware (logging, auth) sees it like any other client error.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { spec, middleware, implement, server, reject, ApiError } from '../src/index';

const seen = middleware('seen');
const api = spec({
  endpoints: seen.group({
    save: { body: z.object({ name: z.string() }), response: z.object({ name: z.string() }) },
    note: { body: z.string().optional(), response: z.object({ got: z.string().nullable() }) },
    upload: { files: { doc: z.file() }, body: z.object({ title: z.string() }), response: z.object({ title: z.string() }) },
    rows: { streamIn: z.object({ v: z.number() }), response: z.object({ sum: z.number() }) },
  }),
});

function makeApp(opts: { deny?: boolean } = {}) {
  const errors: unknown[] = [];
  const bodies: unknown[] = [];
  const app = server(api, [
    implement(api)
      .middleware(seen, async (io) => {
        if (opts.deny) {throw reject(401, 'UNAUTHORIZED');}
        bodies.push(io.body);
        try {
          return await io.next();
        } catch (err) {
          errors.push(err);
          throw err;
        }
      })
      .handlers({
        save: ({ data }) => ({ name: data.name }),
        note: ({ data }) => ({ got: data ?? null }),
        upload: ({ data }) => ({ title: data.title }),
        rows: async ({ stream }) => {
          let sum = 0;
          for await (const r of stream) {sum += r.v;}
          return { sum };
        },
      }),
  ]);
  return { app, errors, bodies };
}

const post = (path: string, body: BodyInit | null, contentType?: string) =>
  new Request(`http://t${path}`, { method: 'POST', headers: contentType ? { 'content-type': contentType } : {}, body });

describe('malformed JSON body', () => {
  it('answers 400 BAD_REQUEST with a plain message, not the parser text', async () => {
    const { app } = makeApp();
    const res = await app.fetch(post('/save', '{"name": "x",', 'application/json'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({ code: 'BAD_REQUEST', message: "The request body isn't valid JSON." });
  });

  it('reaches wrapping middleware as a 400 ApiError (io.body is undefined)', async () => {
    const { app, errors, bodies } = makeApp();
    await app.fetch(post('/save', 'not json', 'application/json'));
    expect(bodies).toEqual([undefined]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ApiError);
    expect(errors[0]).toMatchObject({ status: 400, code: 'BAD_REQUEST' });
  });

  it('middleware that rejects first wins over the bad body', async () => {
    const { app } = makeApp({ deny: true });
    const res = await app.fetch(post('/save', 'not json', 'application/json'));
    expect(res.status).toBe(401);
  });

  it('a non-JSON content type with a non-JSON body is the same 400', async () => {
    const { app } = makeApp();
    const res = await app.fetch(post('/save', 'name=x', 'text/plain'));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('BAD_REQUEST');
  });

  it('a multipart body sent to a JSON endpoint is the same 400', async () => {
    const { app } = makeApp();
    const form = new FormData();
    form.set('name', 'x');
    const res = await app.fetch(post('/save', form));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('BAD_REQUEST');
  });

  it('a well-formed body still parses', async () => {
    const { app, bodies } = makeApp();
    const res = await app.fetch(post('/save', JSON.stringify({ name: 'x' }), 'application/json'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: 'x' });
    expect(bodies).toEqual([{ name: 'x' }]);
  });
});

describe('empty body', () => {
  it('a required body that is missing is a 400 VALIDATION', async () => {
    const { app } = makeApp();
    const res = await app.fetch(post('/save', null));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('VALIDATION');
  });

  it('an optional body that is missing reaches the handler as undefined', async () => {
    const { app } = makeApp();
    const res = await app.fetch(post('/note', null));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ got: null });
  });
});

describe('file endpoints', () => {
  it('a body that is not form data is a 400 with a plain message', async () => {
    const { app, errors } = makeApp();
    const res = await app.fetch(post('/upload', '{"title":"x"}', 'application/json'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({ code: 'BAD_REQUEST', message: "The request body isn't valid multipart form data." });
    expect(errors).toHaveLength(1);
  });

  it('a malformed JSON `body` field is a 400', async () => {
    const { app } = makeApp();
    const form = new FormData();
    form.set('doc', new File(['hi'], 'a.txt'));
    form.set('body', '{"title":');
    const res = await app.fetch(post('/upload', form));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({ code: 'BAD_REQUEST', message: "The request body isn't valid JSON." });
  });
});

describe('NDJSON item stream', () => {
  it('a malformed line is a 400 with a plain message', async () => {
    const { app } = makeApp();
    const res = await app.fetch(post('/rows', '{"v":1}\n{"v":\n', 'application/x-ndjson'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({ code: 'BAD_REQUEST', message: "A request body item isn't valid JSON." });
  });

  it('a malformed trailing item (no newline) is the same 400', async () => {
    const { app } = makeApp();
    const res = await app.fetch(post('/rows', '{"v":1}\n{oops', 'application/x-ndjson'));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('BAD_REQUEST');
  });
});
