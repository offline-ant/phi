import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import {
  anthropicTranscriber, claudeAccessToken, createPublicBackends, parseAnthropicOptions, type AnthropicDependencies,
} from '../../extensions/sound/index.ts';

interface Session { socket: ServerSocket; url: string; headers: Record<string, string | string[] | undefined>; text: string[]; audio: Buffer[] }

/** A fake voice_stream server; `onSession` scripts each connection. */
async function server(onSession: (session: Session) => void, refuse?: number) {
  const host = new WebSocketServer({ port: 0, host: '127.0.0.1',
    verifyClient: refuse ? (_info, done) => done(false, refuse) : undefined });
  await once(host, 'listening');
  const sessions: Session[] = [];
  host.on('connection', (socket, request) => {
    const session: Session = { socket, url: request.url ?? '', headers: request.headers, text: [], audio: [] };
    sessions.push(session);
    socket.on('message', (data, binary) => {
      if (binary) session.audio.push(Buffer.from(data as Buffer));
      else session.text.push(String(data));
    });
    onSession(session);
  });
  const address = host.address();
  assert.ok(address && typeof address !== 'string');
  return { url: `ws://127.0.0.1:${address.port}`, sessions,
    close: () => new Promise<void>((resolve) => { for (const client of host.clients) client.terminate(); host.close(() => resolve()); }) };
}

const send = (socket: ServerSocket, value: object) => socket.send(JSON.stringify(value));
const deps = (extra: AnthropicDependencies = {}): AnthropicDependencies => ({ token: () => 'synthetic-token', ...extra });
function recorder() {
  const partials: string[] = []; const errors: string[] = [];
  return { partials, errors, events: { partial: (text: string) => partials.push(text), error: (message: string) => errors.push(message) } };
}
const until = async (check: () => boolean) => { while (!check()) await new Promise((resolve) => setTimeout(resolve, 5)); };

test('anthropic streams audio, reports the whole transcript across utterances and finishes on the endpoint', async (t) => {
  const host = await server((session) => {
    session.socket.on('message', (data, binary) => {
      if (binary || String(data) !== '{"type":"CloseStream"}') return;
      send(session.socket, { type: 'TranscriptText', data: 'second part.' });
      send(session.socket, { type: 'TranscriptEndpoint' });
    });
  });
  t.after(() => host.close());
  const { partials, errors, events } = recorder();
  const transcriber = await anthropicTranscriber({ url: host.url, language: 'de' }, events, new AbortController().signal, deps());
  await until(() => host.sessions.length === 1 && host.sessions[0].text.length === 1);
  const session = host.sessions[0];
  assert.match(session.url, /^\/api\/ws\/speech_to_text\/voice_stream\?/);
  const query = new URLSearchParams(session.url.split('?')[1]);
  assert.equal(query.get('encoding'), 'linear16');
  assert.equal(query.get('sample_rate'), '16000');
  assert.equal(query.get('channels'), '1');
  assert.equal(query.get('language'), 'de');
  assert.equal(session.headers.authorization, 'Bearer synthetic-token');
  assert.equal(session.headers['x-app'], 'cli');
  assert.deepEqual(session.text, ['{"type":"KeepAlive"}']);

  transcriber.write(Buffer.from([1, 2, 3, 4]));
  transcriber.write(Buffer.from([5, 6]));
  await until(() => session.audio.length === 2);
  assert.deepEqual(Buffer.concat(session.audio), Buffer.from([1, 2, 3, 4, 5, 6]));

  send(session.socket, { type: 'TranscriptText', data: 'Hello' });
  send(session.socket, { type: 'TranscriptText', data: 'Hello there.' });
  send(session.socket, { type: 'TranscriptEndpoint' });
  send(session.socket, { type: 'TranscriptInterim', data: 'And' });
  await until(() => partials.length === 3);
  assert.deepEqual(partials, ['Hello', 'Hello there.', 'Hello there. And']);

  const finished = transcriber.finish();
  assert.equal(transcriber.finish(), finished);
  assert.equal(await finished, 'Hello there. second part.');
  assert.equal(session.text.at(-1), '{"type":"CloseStream"}');
  assert.throws(() => transcriber.write(Buffer.from([1, 2])), /closed/);
  await once(session.socket, 'close');
  assert.deepEqual(errors, []);
  transcriber.close(); transcriber.close();
});

test('anthropic finish keeps the pending interim when no endpoint comes, by no-data or safety timeout', async (t) => {
  let answer = false;
  const host = await server((session) => {
    session.socket.on('message', (data, binary) => {
      if (binary || String(data) !== '{"type":"CloseStream"}') return;
      if (answer) send(session.socket, { type: 'TranscriptText', data: 'late words' }); // and never an endpoint
    });
  });
  t.after(() => host.close());
  const quiet = await anthropicTranscriber({ url: host.url }, recorder().events, new AbortController().signal,
    deps({ noDataMs: 30, safetyMs: 5_000 }));
  await until(() => host.sessions.length === 1);
  send(host.sessions[0].socket, { type: 'TranscriptText', data: 'pending words' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = Date.now();
  assert.equal(await quiet.finish(), 'pending words');
  assert.ok(Date.now() - started < 1_000);

  answer = true;
  const late = await anthropicTranscriber({ url: host.url }, recorder().events, new AbortController().signal,
    deps({ noDataMs: 30, safetyMs: 200 }));
  // Text after CloseStream stops the no-data wait; without an endpoint the safety timeout ends it.
  const lateStarted = Date.now();
  assert.equal(await late.finish(), 'late words');
  assert.ok(Date.now() - lateStarted >= 150);
});

test('anthropic reports server errors and unexpected closes, but keeps the transcript while finishing', async (t) => {
  const host = await server(() => {});
  t.after(() => host.close());
  const failing = recorder();
  await anthropicTranscriber({ url: host.url }, failing.events, new AbortController().signal, deps());
  await until(() => host.sessions.length === 1);
  send(host.sessions[0].socket, { type: 'TranscriptError', description: 'audio format rejected' });
  await until(() => failing.errors.length === 1);
  assert.match(failing.errors[0], /audio format rejected/);

  const dropped = recorder();
  await anthropicTranscriber({ url: host.url }, dropped.events, new AbortController().signal, deps());
  await until(() => host.sessions.length === 2);
  host.sessions[1].socket.close(4000, 'gone');
  await until(() => dropped.errors.length === 1);
  assert.match(dropped.errors[0], /code 4000: gone/);

  const salvaged = recorder();
  const transcriber = await anthropicTranscriber({ url: host.url }, salvaged.events, new AbortController().signal, deps());
  await until(() => host.sessions.length === 3);
  const session = host.sessions[2];
  session.socket.on('message', (data) => { if (String(data) === '{"type":"CloseStream"}') send(session.socket, { type: 'error', message: 'boom' }); });
  send(session.socket, { type: 'TranscriptText', data: 'kept' });
  await until(() => salvaged.partials.length === 1);
  assert.equal(await transcriber.finish(), 'kept');
  assert.deepEqual(salvaged.errors, []);
});

test('anthropic open fails clearly on a refused upgrade, cancels on abort and releases on close', async (t) => {
  const refused = await server(() => {}, 401);
  t.after(() => refused.close());
  await assert.rejects(anthropicTranscriber({ url: refused.url }, recorder().events, new AbortController().signal, deps()),
    (error: Error) => /refused or dropped the connection/.test(error.message) && /claude/.test(error.message) && !error.message.includes('synthetic-token'));

  const host = await server(() => {});
  t.after(() => host.close());
  const controller = new AbortController();
  controller.abort(new Error('stop now'));
  await assert.rejects(anthropicTranscriber({ url: host.url }, recorder().events, controller.signal, deps()), /stop now|aborted/);

  const live = new AbortController();
  const transcriber = await anthropicTranscriber({ url: host.url }, recorder().events, live.signal, deps());
  await until(() => host.sessions.length === 1);
  const finished = transcriber.finish();
  live.abort();
  await assert.rejects(finished, /cancelled/);
  await once(host.sessions[0].socket, 'close');
});

test('claude login is read from CLAUDE_CONFIG_DIR, with clear errors and never refreshed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sound-anthropic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: dir };
  assert.throws(() => claudeAccessToken(env), /No Claude login .*run `claude`/);
  const file = path.join(dir, '.credentials.json');
  fs.writeFileSync(file, '{not json');
  assert.throws(() => claudeAccessToken(env), /Cannot read the Claude login/);
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'secret-token', expiresAt: 2_000 } }));
  assert.equal(claudeAccessToken(env, 1_000), 'secret-token');
  assert.throws(() => claudeAccessToken(env, 2_000), (error: Error) => /expired/.test(error.message) && !error.message.includes('secret-token'));
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: {} }));
  assert.throws(() => claudeAccessToken(env), /No Claude login/);
  const before = fs.statSync(file).mtimeMs;
  assert.throws(() => claudeAccessToken(env));
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test('anthropic options are strictly validated and the backend is registered publicly', () => {
  assert.deepEqual(parseAnthropicOptions({}), {});
  assert.deepEqual(parseAnthropicOptions({ language: 'en-US', url: 'wss://example.test', timeoutMs: 500 }),
    { language: 'en-US', url: 'wss://example.test/', timeoutMs: 500 });
  for (const value of [null, [], { extra: 1 }, { language: '' }, { language: 'english please' }, { url: 'https://example.test' },
    { url: 'wss://u:p@example.test' }, { url: 'wss://example.test?x=1' }, { timeoutMs: 0 }]) {
    assert.throws(() => parseAnthropicOptions(value), Error, JSON.stringify(value));
  }
  const registry = createPublicBackends();
  assert.deepEqual(registry.ids(), ['local', 'anthropic']);
  assert.equal(registry.prepare('anthropic', {}).backend, 'anthropic');
  assert.throws(() => registry.prepare('anthropic', { model: 'x' }), /only language, url and timeoutMs/);
});
