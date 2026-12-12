import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { postgresPubSub, type PostgresPubSubOptions } from '../src/index';
import { fresh, litePool, until, wait, type FakeClient, type LitePool } from './helpers';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());
beforeEach(() => {
  pool.failConnects(0);
});

/** Two "processes" on one prefix (separate origins), each recording what its subscriber hears. */
async function pair(opts: Omit<PostgresPubSubOptions, 'prefix'> = {}) {
  const prefix = fresh();
  const errors: unknown[] = [];
  const a = postgresPubSub(pool, { prefix, poll: 10, onError: (e) => errors.push(e), ...opts });
  const b = postgresPubSub(pool, { prefix, poll: 10, onError: (e) => errors.push(e), ...opts });
  await Promise.all([a.ready, b.ready]);
  const heardA: string[] = [];
  const heardB: string[] = [];
  const offA = a.subscribe((m) => heardA.push(m));
  const offB = b.subscribe((m) => heardB.push(m));
  return { prefix, a, b, heardA, heardB, offA, offB, errors };
}

/** The one live connection opened since `baseline`: the listening connection. */
function listener(baseline: number): FakeClient {
  const live = pool.clients.slice(baseline).filter((c) => !c.released);
  expect(live).toHaveLength(1);
  return live[0]!;
}

describe('postgresPubSub', () => {
  it('delivers locally at once and to other processes by NOTIFY, each exactly once', async () => {
    const { a, b, heardA, heardB } = await pair();
    await Promise.all([a.listening, b.listening]);
    await a.publish('hello');
    expect(heardA).toEqual(['hello']); // local, synchronous with the publish
    await until(() => heardB.length === 1);
    await b.publish('');
    await until(() => heardA.length === 2);
    await wait(30);
    expect(heardA).toEqual(['hello', '']);
    expect(heardB).toEqual(['hello', '']);
    a.close();
    b.close();
  });

  it('a message too large for a notification is read back from the table', async () => {
    const { a, b, heardB } = await pair();
    await Promise.all([a.listening, b.listening]);
    const big = 'x'.repeat(10_000);
    await a.publish(big);
    await until(() => heardB.length === 1);
    expect(heardB[0]).toBe(big);
    a.close();
    b.close();
  });

  it('ignores foreign, duplicate, vanished and stale notifications', async () => {
    const prefix = fresh();
    const ps = postgresPubSub(pool, { prefix });
    const other = postgresPubSub(pool, { prefix, listen: false });
    const heard: string[] = [];
    const baseline = pool.clients.length;
    ps.subscribe((m) => heard.push(m));
    await ps.listening;
    const c = listener(baseline); // the listening connection (the migration's client came first and is released)
    await other.publish('real');
    await until(() => heard.length === 1);
    const { rows } = await pool.query(`SELECT max(id)::integer AS id FROM ${prefix}pubsub`);
    const id = (rows[0] as { id: number }).id;
    c.emitter.emit('notification', { channel: `${prefix}pubsub`, payload: 'not ours' });
    c.emitter.emit('notification', { channel: `${prefix}pubsub` }); // no payload
    c.emitter.emit('notification', { channel: 'elsewhere', payload: `${id + 50}:abc:x` });
    c.emitter.emit('notification', { channel: `${prefix}pubsub`, payload: `${id}:abc:dup` }); // already delivered
    c.emitter.emit('notification', { channel: `${prefix}pubsub`, payload: `${id + 99}:abc` }); // no such row
    await wait(50);
    expect(heard).toEqual(['real']);
    ps.close();
    c.emitter.emit('notification', { channel: `${prefix}pubsub`, payload: `${id + 100}:abc:late` }); // a closed connection
    await wait(20);
    expect(heard).toEqual(['real']);
  });

  it('polls when listen is false', async () => {
    const { a, b, heardA, heardB, errors } = await pair({ listen: false });
    await Promise.all([a.listening, b.listening]); // polling from a known position
    await a.publish('m1');
    await until(() => heardB.length === 1);
    await wait(40);
    expect(heardA).toEqual(['m1']); // its own row is not delivered twice
    expect(pool.clients.filter((c) => !c.released)).toEqual([]);
    expect(errors).toEqual([]);
    a.close();
    b.close();
  });

  it('falls back to polling when the connection drops, then reconnects and listens again', async () => {
    const { a, b, heardB, errors } = await pair();
    await Promise.all([a.listening, b.listening]);
    const before = pool.clients.filter((c) => !c.released);
    for (const c of before) {c.emitter.emit('error', new Error('connection terminated'));}
    for (const c of before) {c.emitter.emit('end');} // after the error: ignored
    expect(before.every((c) => c.released)).toBe(true);
    await a.publish('while-down'); // nobody listens: b's poll picks it up
    await until(() => heardB.length === 1);
    await until(() => pool.clients.filter((c) => !c.released).length === 1); // reconnected, still one for both
    await a.publish('after');
    await until(() => heardB.length === 2);
    await wait(40);
    expect(heardB).toEqual(['while-down', 'after']);
    expect(errors).toEqual([]);
    a.close();
    b.close();
  });

  it('an ended connection is replaced too', async () => {
    const { a, b, heardB } = await pair();
    await Promise.all([a.listening, b.listening]);
    for (const c of pool.clients.filter((x) => !x.released)) {c.emitter.emit('end');}
    await until(() => pool.clients.filter((c) => !c.released).length === 1);
    await a.publish('x');
    await until(() => heardB.length === 1);
    a.close();
    b.close();
  });

  it('retries failed connects and LISTENs with capped backoff, polling meanwhile', async () => {
    const prefix = fresh();
    const errors: unknown[] = [];
    const ps = postgresPubSub(pool, { prefix, poll: 10, maxBackoff: 150, onError: (e) => errors.push(e) });
    const other = postgresPubSub(pool, { prefix, listen: false });
    await ps.ready;
    pool.failConnects(3);
    const heard: string[] = [];
    ps.subscribe((m) => heard.push(m));
    await until(() => errors.length === 1);
    await other.publish('polled');
    await until(() => heard.length === 1);
    await until(() => errors.length === 3);
    pool.fail(/^LISTEN/);
    pool.fail(/^LISTEN/);
    await until(() => errors.length === 5, 5000);
    await until(() => pool.clients.some((c) => !c.released), 5000);
    await other.publish('listened');
    await until(() => heard.length === 2);
    expect(heard).toEqual(['polled', 'listened']);
    expect(String(errors[0])).toContain('injected: connect');
    expect(String(errors[4])).toContain('LISTEN');
    ps.close();
  });

  it('stops cleanly mid-connect, and a resubscribe listens once', async () => {
    const prefix = fresh();
    const errors: unknown[] = [];
    const ps = postgresPubSub(pool, { prefix, onError: (e) => errors.push(e) });
    await ps.ready;
    const live = (): FakeClient[] => pool.clients.filter((c) => !c.released);
    const baseline = pool.clients.length;

    // unsubscribed while connecting: the connection is closed as soon as it arrives
    let release = pool.holdConnects();
    let started = pool.connects;
    const off = ps.subscribe(() => {});
    await until(() => pool.connects > started); // the connect is in flight (held)
    off();
    release();
    await until(() => pool.clients.length === baseline + 1); // it arrived...
    await until(() => live().length === 0); // ...and was closed
    expect(pool.clients.length).toBe(baseline + 1);

    // stopped while a failing connect is in flight: no retry is scheduled
    pool.failConnects(1);
    release = pool.holdConnects();
    started = pool.connects;
    const off2 = ps.subscribe(() => {});
    await until(() => pool.connects > started);
    off2();
    release();
    await until(() => errors.length === 1);
    await wait(200); // past the first reconnect backoff (100 ms): a retry would have connected by now
    expect(live()).toEqual([]);
    expect(errors).toHaveLength(1);

    // stopped while a reconnect is pending: the retry is cancelled
    pool.failConnects(1);
    const off4 = ps.subscribe(() => {});
    await until(() => errors.length === 2);
    off4();
    await wait(200);
    expect(live()).toEqual([]);

    // unsubscribed and resubscribed at once: one connection
    ps.subscribe(() => {})();
    const heard: string[] = [];
    const off3 = ps.subscribe((m) => heard.push(m));
    await until(() => live().length === 1);
    await wait(30);
    expect(live()).toHaveLength(1);
    await ps.publish('mine');
    expect(heard).toEqual(['mine']);
    ps.close();
    off3(); // after close: nothing to stop
    expect(live()).toEqual([]);
  });

  it('a listener may unsubscribe mid-dispatch; only the last one stops the connection', async () => {
    const ps = postgresPubSub(pool, { prefix: fresh() });
    const seen: string[] = [];
    const off1 = ps.subscribe((m) => {
      seen.push(`1:${m}`);
      off1();
    });
    const off2 = ps.subscribe((m) => seen.push(`2:${m}`));
    await ps.publish('a');
    await ps.publish('b');
    expect(seen).toEqual(['1:a', '2:a', '2:b']);
    off2();
  });

  it('prunes messages past retention every 100 publishes', async () => {
    const prefix = fresh();
    let t = 1_000_000;
    const ps = postgresPubSub(pool, { prefix, retention: 1000, now: () => t });
    for (let i = 0; i < 99; i++) {await ps.publish(`m${i}`);}
    t += 5000;
    await ps.publish('fresh'); // the 100th prunes first
    const { rows } = await pool.query(`SELECT body FROM ${prefix}pubsub`);
    expect(rows).toEqual([{ body: 'fresh' }]);
  });

  it('remembers a bounded number of delivered ids', async () => {
    const prefix = fresh();
    const ps = postgresPubSub(pool, { prefix, listen: false, poll: 5 });
    await ps.ready;
    let heard = 0;
    ps.subscribe(() => void heard++);
    await ps.listening; // polling from a known position: the rows below come after it
    await pool.query(`INSERT INTO ${prefix}pubsub (origin, body, at) SELECT 'elsewhere', 'm' || g, 0 FROM generate_series(1, 1100) AS g`);
    await until(() => heard === 1100);
    ps.close();
  });

  it('inlines bodies up to 7000 bytes in the notification and reads larger ones back, multibyte included', async () => {
    const { prefix, a, b, heardB } = await pair();
    await Promise.all([a.listening, b.listening]);
    const bodies = ['a'.repeat(7000), 'a'.repeat(7001), 'é'.repeat(3500), 'é'.repeat(3501), '€'.repeat(2334)];
    const from = pool.notifications.length;
    for (const body of bodies) {await a.publish(body);}
    await until(() => heardB.length === bodies.length);
    expect(heardB).toEqual(bodies);
    const payloads = pool.notifications.slice(from).filter((n) => n.channel === `${prefix}pubsub`).map((n) => n.payload!);
    expect(payloads.map((p) => p.split(':').length === 3)).toEqual([true, false, true, false, false]); // '€' is 3 bytes: 7002
    a.close();
    b.close();
  });

  it('a notification ahead of unread rows reads every page up to its id', async () => {
    const prefix = fresh();
    const ps = postgresPubSub(pool, { prefix });
    let heard = 0;
    const baseline = pool.clients.length;
    ps.subscribe(() => void heard++);
    await ps.listening; // listening from a known position: the rows below come after it
    await pool.query(`INSERT INTO ${prefix}pubsub (origin, body, at) SELECT 'e15e', 'm' || g, 0 FROM generate_series(1, 1234) AS g`); // no NOTIFY
    const { rows } = await pool.query(`SELECT max(id)::integer AS id FROM ${prefix}pubsub`);
    const top = (rows[0] as { id: number }).id;
    listener(baseline).emitter.emit('notification', { channel: `${prefix}pubsub`, payload: `${top}:e15e:m1234` });
    await until(() => heard === 1234);
    await wait(30);
    expect(heard).toBe(1234);
    ps.close();
  });

  it('a publish that commits late (an id stepped over) is delivered once, listening or polling', async () => {
    for (const listen of [true, false]) {
      const prefix = fresh();
      const ps = postgresPubSub(pool, { prefix, listen, poll: 10 });
      const other = postgresPubSub(pool, { prefix, listen: false });
      const heard: string[] = [];
      ps.subscribe((m) => heard.push(m));
      await ps.listening;
      const late = Number(((await pool.query(`SELECT nextval('${prefix}pubsub_id_seq')::integer AS id`)).rows[0] as { id: number }).id); // allocated, not committed
      await other.publish('after');
      await until(() => heard.length === 1);
      await pool.query(`INSERT INTO ${prefix}pubsub (id, origin, body, at) VALUES ($1, 'e15e', 'late', 0)`, [late]);
      if (listen) {await pool.query(`SELECT pg_notify($1, $2)`, [`${prefix}pubsub`, `${late}:e15e:late`]);}
      await until(() => heard.length === 2);
      if (listen) {await pool.query(`SELECT pg_notify($1, $2)`, [`${prefix}pubsub`, `${late}:e15e:late`]);} // again: handled
      await wait(50);
      expect(heard).toEqual(['after', 'late']);
      ps.close();
    }
  });

  it('a late id whose body is too large is read back through the gap re-check', async () => {
    const prefix = fresh();
    const ps = postgresPubSub(pool, { prefix });
    const other = postgresPubSub(pool, { prefix, listen: false });
    const heard: string[] = [];
    ps.subscribe((m) => heard.push(m));
    await ps.listening;
    const late = Number(((await pool.query(`SELECT nextval('${prefix}pubsub_id_seq')::integer AS id`)).rows[0] as { id: number }).id);
    await other.publish('after');
    await until(() => heard.length === 1);
    await pool.query(`INSERT INTO ${prefix}pubsub (id, origin, body, at) VALUES ($1, 'e15e', 'big', 0)`, [late]);
    await pool.query(`SELECT pg_notify($1, $2)`, [`${prefix}pubsub`, `${late}:e15e`]);
    await until(() => heard.length === 2);
    expect(heard).toEqual(['after', 'big']);
    ps.close();
  });

  it('forgets gaps past retention and beyond the newest 1024', async () => {
    const prefix = fresh();
    const ps = postgresPubSub(pool, { prefix, listen: false, poll: 10, retention: 100 });
    const other = postgresPubSub(pool, { prefix, listen: false });
    const heard: string[] = [];
    ps.subscribe((m) => heard.push(m));
    await ps.listening;
    const seq = `${prefix}pubsub_id_seq`;
    await pool.query(`SELECT setval('${seq}', nextval('${seq}') + 1100)`); // 1101 ids stepped over
    await other.publish('one');
    await until(() => heard.length === 1);
    await pool.query(`SELECT setval('${seq}', nextval('${seq}') + 5)`); // more gaps: the oldest are dropped
    await other.publish('two');
    await until(() => heard.length === 2);
    const holes = pool.queries.filter((q) => q.text.includes('= ANY($1::bigint[])') && q.text.includes(`${prefix}pubsub`));
    expect((holes.at(-1)!.values![0] as unknown[]).length).toBe(1024);
    await wait(250); // the gaps are now past retention (only "at least" matters here)
    const reads = (): number => pool.queries.filter((q) => q.text.includes('WHERE id > $1') && q.text.includes(`${prefix}pubsub`)).length;
    const nextRead = async (): Promise<void> => {
      const n = reads();
      await until(() => reads() > n);
    };
    await nextRead(); // a poll that started after they aged: it forgets them
    const before = pool.queries.length;
    await nextRead();
    await nextRead(); // two more polls, neither re-checks a gap
    expect(pool.queries.slice(before).some((q) => q.text.includes('= ANY($1::bigint[])') && q.text.includes(`${prefix}pubsub`))).toBe(false);
    expect(heard).toEqual(['one', 'two']);
    ps.close();
  });

  it('a failed prune is reported and the publish goes through', async () => {
    const prefix = fresh();
    const errors: unknown[] = [];
    const ps = postgresPubSub(pool, { prefix, onError: (e) => errors.push(e) });
    const quiet = postgresPubSub(pool, { prefix });
    for (let i = 0; i < 99; i++) {await ps.publish(`m${i}`);}
    pool.fail(new RegExp(`DELETE FROM ${prefix}pubsub`));
    await ps.publish('hundredth');
    expect(errors).toHaveLength(1);
    const { rows } = await pool.query(`SELECT count(*)::integer AS n FROM ${prefix}pubsub`);
    expect(rows).toEqual([{ n: 100 }]);
    for (let i = 0; i < 99; i++) {await quiet.publish(`q${i}`);}
    pool.fail(new RegExp(`DELETE FROM ${prefix}pubsub`));
    await quiet.publish('swallowed'); // the default onError ignores it
  });

  it('a failed migration rejects publish and reports to onError on subscribe', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}pubsub (id integer)`);
    const errors: unknown[] = [];
    const ps = postgresPubSub(pool, { prefix, listen: false, onError: (e) => errors.push(e) });
    await expect(ps.publish('x')).rejects.toThrow();
    ps.subscribe(() => {});
    await until(() => errors.length > 0);
    ps.close();
    const quiet = postgresPubSub(pool, { prefix, listen: false, poll: 5 }); // the default onError swallows
    quiet.subscribe(() => {});
    await wait(30);
    quiet.close();
  });
});
