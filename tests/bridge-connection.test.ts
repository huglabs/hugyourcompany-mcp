import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { BridgeConnection, type BridgeHandlers, type StartTurn, type StopTurn } from '../src/bridge/connection.js';

const hello = { machine: 'laptop-raul', runtime: 'claude-code', runtime_version: '2.1.305', bridge_version: '1.0.0', api_key_in_use: false };
const welcome = { type: 'welcome', agent: { id: 8, name: 'Ana', slug: 'ana' }, heartbeat_seconds: 30, watchdog_seconds: 1800 };

type Frame = Record<string, any>;

/** A platform that records what the bridge sends; `answer` reacts to each connection. */
async function fakePlatform(opts: { refuse?: number } = {}) {
  const http = createServer((_req, res) => {
    res.writeHead(opts.refuse ?? 404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const requests: IncomingMessage[] = [];
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  http.on('upgrade', (req, socket, head) => {
    if (opts.refuse) {
      socket.end(`HTTP/1.1 ${opts.refuse} Unauthorized\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      requests.push(req);
      sockets.push(ws);
      ws.on('message', (d) => {
        frames.push(JSON.parse(d.toString()));
        waiters.splice(0).forEach((w) => w());
      });
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/api/v1/agents/bridge/ws`,
    sockets,
    requests,
    frames,
    last: () => sockets[sockets.length - 1],
    send: (frame: Frame) => sockets[sockets.length - 1].send(JSON.stringify(frame)),
    /** Waits until the bridge has sent a frame matching pred. */
    async until(pred: (f: Frame) => boolean, ms = 2000): Promise<Frame> {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = frames.find(pred);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`no frame matched; got ${JSON.stringify(frames)}`);
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 50);
        });
      }
    },
    close: () =>
      new Promise<void>((r) => {
        sockets.forEach((s) => s.terminate());
        wss.close();
        http.close(() => r());
      }),
  };
}

function recorder() {
  const seen = { welcomes: 0, starts: [] as StartTurn[], stops: [] as StopTurn[], disconnects: 0 };
  const handlers: BridgeHandlers = {
    onWelcome: () => seen.welcomes++,
    onStartTurn: (f) => seen.starts.push(f),
    onStopTurn: (f) => seen.stops.push(f),
    onDisconnect: () => seen.disconnects++,
  };
  return { seen, handlers };
}

async function eventually(check: () => boolean, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function bridge(url: string, handlers: BridgeHandlers, agent?: string) {
  return new BridgeConnection({ url, apiKey: 'hya_secret', hello, agent, handlers, minDelayMs: 10, maxDelayMs: 20 });
}

test('says hello with the key, runs a turn and sends its lines in order', async (t) => {
  const p = await fakePlatform();
  t.after(p.close);
  const { seen, handlers } = recorder();
  const b = bridge(p.url, handlers, 'ana');
  const done = b.run();

  const h = await p.until((f) => f.type === 'hello');
  assert.deepEqual(h, { type: 'hello', ...hello });
  assert.equal(p.requests[0].headers.authorization, 'Bearer hya_secret');
  assert.equal(p.requests[0].headers.origin, undefined, 'the server refuses a handshake with Origin');

  p.send(welcome);
  p.send({ type: 'start_turn', run_id: 41, prompt: 'Fix the build', resume_session: '', model: '' });
  await eventually(() => seen.starts.length === 1);
  assert.equal(seen.welcomes, 1);
  assert.equal(seen.starts[0].prompt, 'Fix the build');

  b.sendStatus({ run_id: 41, status: 'started' });
  b.sendLine(41, '{"type":"system"}');
  b.sendLine(41, '{"type":"assistant"}');
  b.sendLine(99, 'another run');
  await p.until((f) => f.type === 'turn_event' && f.seq === 2);
  p.send({ type: 'ack', run_id: 41, seq: 2 });
  b.sendStatus({ run_id: 41, status: 'finished', session_id: 's1', result: 'Done.' });
  await p.until((f) => f.type === 'turn_status' && f.status === 'finished');

  const events = p.frames.filter((f) => f.type === 'turn_event');
  assert.deepEqual(events.map((f) => [f.run_id, f.seq, f.line]), [
    [41, 1, '{"type":"system"}'],
    [41, 2, '{"type":"assistant"}'],
  ]);

  b.sendLine(41, 'after the end');
  b.close();
  assert.equal(await done, 0);
  assert.equal(p.frames.filter((f) => f.type === 'turn_event').length, 2, 'nothing is sent once the turn ended');
});

test('an ack that does not move sends the unacknowledged lines again, once', async (t) => {
  const p = await fakePlatform();
  t.after(p.close);
  const { handlers } = recorder();
  const b = bridge(p.url, handlers);
  const done = b.run();
  await p.until((f) => f.type === 'hello');
  p.send(welcome);
  p.send({ type: 'start_turn', run_id: 7, prompt: 'x', resume_session: '', model: '' });
  await new Promise((r) => setTimeout(r, 50));

  b.sendLine(7, 'one');
  b.sendLine(7, 'two');
  b.sendLine(7, 'three');
  await p.until((f) => f.seq === 3);
  p.send({ type: 'ack', run_id: 7, seq: 1 });
  p.send({ type: 'ack', run_id: 7, seq: 1 });
  p.send({ type: 'ack', run_id: 7, seq: 1 });
  await eventually(() => p.frames.filter((f) => f.type === 'turn_event').length === 5);
  await new Promise((r) => setTimeout(r, 50));

  const seqs = p.frames.filter((f) => f.type === 'turn_event').map((f) => f.seq);
  assert.deepEqual(seqs, [1, 2, 3, 2, 3]);
  b.close();
  await done;
});

test('a dropped connection stops the turn and reconnects with a new hello', async (t) => {
  const p = await fakePlatform();
  t.after(p.close);
  const { seen, handlers } = recorder();
  const b = bridge(p.url, handlers);
  const done = b.run();
  await p.until((f) => f.type === 'hello');
  p.send(welcome);
  p.send({ type: 'start_turn', run_id: 5, prompt: 'x', resume_session: '', model: '' });
  await eventually(() => seen.starts.length === 1);

  p.last().terminate();
  await eventually(() => p.sockets.length === 2);
  assert.equal(seen.disconnects, 1);
  await eventually(() => p.frames.filter((f) => f.type === 'hello').length === 2);

  b.sendLine(5, 'late line');
  b.close();
  assert.equal(await done, 0);
  assert.equal(p.frames.filter((f) => f.type === 'turn_event').length, 0, 'the lost turn sends nothing on the new connection');
});

test('stop_turn hands the stop to the runtime', async (t) => {
  const p = await fakePlatform();
  t.after(p.close);
  const { seen, handlers } = recorder();
  const b = bridge(p.url, handlers);
  const done = b.run();
  await p.until((f) => f.type === 'hello');
  p.send(welcome);
  p.send({ type: 'start_turn', run_id: 9, prompt: 'x', resume_session: '', model: '' });
  p.send({ type: 'stop_turn', run_id: 3, reason: 'cancelled' });
  p.send({ type: 'stop_turn', run_id: 9, reason: 'cancelled' });
  await eventually(() => seen.stops.length === 1);
  assert.deepEqual(seen.stops[0], { type: 'stop_turn', run_id: 9, reason: 'cancelled' });
  b.close();
  await done;
});

for (const code of ['replaced', 'unauthorized', 'bad_hello']) {
  test(`error ${code} ends the command instead of reconnecting`, async (t) => {
    const p = await fakePlatform();
    t.after(p.close);
    const { handlers } = recorder();
    const done = bridge(p.url, handlers).run();
    await p.until((f) => f.type === 'hello');
    p.send({ type: 'error', code, message: 'bye' });
    p.last().close();
    assert.equal(await done, 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(p.sockets.length, 1);
  });
}

test('a refused key at the handshake ends the command', async (t) => {
  const p = await fakePlatform({ refuse: 401 });
  t.after(p.close);
  const { handlers } = recorder();
  assert.equal(await bridge(p.url, handlers).run(), 1);
});

test('a key of another agent than --agent ends the command', async (t) => {
  const p = await fakePlatform();
  t.after(p.close);
  const { seen, handlers } = recorder();
  const done = bridge(p.url, handlers, 'bia').run();
  await p.until((f) => f.type === 'hello');
  p.send(welcome);
  assert.equal(await done, 1);
  assert.equal(seen.welcomes, 0);
});
