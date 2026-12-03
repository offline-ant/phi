/** Streaming transcription with an Anthropic (claude.ai) account: the speech-to-text endpoint
 * Claude Code's voice mode uses, signed in with Claude Code's stored login. The endpoint is
 * undocumented; it may change without notice. The login is only read, never refreshed or
 * rewritten, and the token never appears in messages. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SAMPLE_RATE, type BackendDefinition, type Transcriber, type TranscriberEvents } from './backends.ts';
import { optionalTimeoutMs } from './local.ts';
import { objectValue } from './settings.ts';

export interface AnthropicOptions { language?: string; url?: string; timeoutMs?: number }

export const ANTHROPIC_SPEECH_URL = 'wss://api.anthropic.com';
const ROUTE = 'api/ws/speech_to_text/voice_stream';
const KEEP_ALIVE = '{"type":"KeepAlive"}';
const CLOSE_STREAM = '{"type":"CloseStream"}';
const KEEP_ALIVE_MS = 8_000;
/** After CloseStream: no transcript message within this long means nothing more is coming. */
const NO_DATA_MS = 1_500;
/** After CloseStream: the longest wait for the final transcript. */
const SAFETY_MS = 5_000;
const OPEN_TIMEOUT_MS = 10_000;
const RENEW = 'run `claude` once to sign in or renew it';

export function parseAnthropicOptions(value: unknown): AnthropicOptions {
  if (!objectValue(value) || Object.keys(value).some((key) => !['language', 'url', 'timeoutMs'].includes(key))) {
    throw new Error('Anthropic backend accepts only language, url and timeoutMs.');
  }
  if (value.language !== undefined && (typeof value.language !== 'string' || !/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/.test(value.language))) {
    throw new Error('language must be a language code such as "en".');
  }
  let url: string | undefined;
  if (value.url !== undefined) {
    const parsed = typeof value.url === 'string' ? URL.parse(value.url) : null;
    if (!parsed || !['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('Anthropic backend url must be an explicit credential-free ws(s) base URL.');
    }
    url = parsed.href;
  }
  const timeoutMs = optionalTimeoutMs(value.timeoutMs);
  return { ...(value.language === undefined ? {} : { language: value.language as string }),
    ...(url === undefined ? {} : { url }), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

/** Claude Code's stored claude.ai access token, read only. */
export function claudeAccessToken(env: NodeJS.ProcessEnv = process.env, now = Date.now()): string {
  const file = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), '.credentials.json');
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`No Claude login in ${file}; ${RENEW}.`);
    throw new Error(`Cannot read the Claude login in ${file}.`);
  }
  const login = objectValue(value) && objectValue(value.claudeAiOauth) ? value.claudeAiOauth : undefined;
  if (!login || typeof login.accessToken !== 'string' || !login.accessToken) throw new Error(`No Claude login in ${file}; ${RENEW}.`);
  if (typeof login.expiresAt === 'number' && login.expiresAt <= now) throw new Error(`The Claude login has expired; ${RENEW}.`);
  return login.accessToken;
}

/** Test seams: the token source and the finishing timeouts. */
export interface AnthropicDependencies { token?: () => string; noDataMs?: number; safetyMs?: number }

/** Opens the stream; resolves once the connection is ready for PCM. */
export async function anthropicTranscriber(options: AnthropicOptions, events: TranscriberEvents, signal: AbortSignal,
  dependencies: AnthropicDependencies = {}): Promise<Transcriber> {
  options = parseAnthropicOptions(options);
  signal.throwIfAborted();
  const token = (dependencies.token ?? claudeAccessToken)();
  const base = options.url ?? ANTHROPIC_SPEECH_URL;
  const target = new URL(ROUTE, base.endsWith('/') ? base : `${base}/`);
  target.search = new URLSearchParams({ encoding: 'linear16', sample_rate: String(SAMPLE_RATE), channels: '1',
    endpointing_ms: '300', utterance_end_ms: '1000', language: options.language ?? 'en',
    use_conversation_engine: 'true' }).toString();
  // Node's WebSocket (undici) takes request headers in its options; the DOM type does not say so.
  const socket = new WebSocket(target, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'phi-sound', 'x-app': 'cli' } } as unknown as string[]);
  socket.binaryType = 'arraybuffer';

  const finals: string[] = [];
  let interim = '';
  let opened = false;
  let closed = false;
  let closeSent = false;
  let keepAlive: NodeJS.Timeout | undefined;
  let noData: NodeJS.Timeout | undefined;
  let safety: NodeJS.Timeout | undefined;
  let finishing: Promise<string> | undefined;
  let settleFinish: ((text: string) => void) | undefined;
  let rejectFinish: ((error: Error) => void) | undefined;
  const text = () => [...finals, interim].map((part) => part.trim()).filter(Boolean).join(' ');
  const promote = () => { if (interim.trim()) finals.push(interim); interim = ''; };

  function release() {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive); clearTimeout(noData); clearTimeout(safety);
    signal.removeEventListener('abort', abort);
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close(1000);
  }
  function resolveFinish() {
    if (!settleFinish) return;
    const settle = settleFinish;
    settleFinish = rejectFinish = undefined;
    promote();
    release();
    settle(text());
  }
  function abort() {
    rejectFinish?.(new Error('Transcription cancelled.'));
    settleFinish = rejectFinish = undefined;
    release();
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error(`Anthropic speech service ${target.host} did not answer in time.`)),
      options.timeoutMs ?? OPEN_TIMEOUT_MS);
    function fail(error: Error) {
      cleanup();
      release();
      reject(error);
    }
    function cleanup() {
      clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onError);
      signal.removeEventListener('abort', onAbort);
    }
    function onOpen() { cleanup(); resolve(); }
    // The WebSocket API hides the upgrade's HTTP status, so a refused login looks like any refusal.
    function onError() {
      fail(new Error(`Anthropic speech service ${target.host} refused or dropped the connection (if the Claude login expired, ${RENEW}).`));
    }
    function onAbort() { fail(signal.reason instanceof Error ? signal.reason : new Error('Transcription cancelled.')); }
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onError);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  opened = true;
  signal.addEventListener('abort', abort, { once: true });
  socket.send(KEEP_ALIVE);
  keepAlive = setInterval(() => { if (socket.readyState === WebSocket.OPEN) socket.send(KEEP_ALIVE); }, KEEP_ALIVE_MS);
  keepAlive.unref();

  socket.addEventListener('message', (event: MessageEvent) => {
    if (closed || typeof event.data !== 'string') return;
    let message: unknown;
    try { message = JSON.parse(event.data); } catch { return; }
    if (!objectValue(message)) return;
    switch (message.type) {
      case 'TranscriptText':
      case 'TranscriptInterim':
        // Text after CloseStream means the final transcript is coming: wait for its endpoint.
        if (closeSent) clearTimeout(noData);
        if (typeof message.data === 'string' && message.data) {
          interim = message.data;
          events.partial(text());
        }
        break;
      case 'TranscriptEndpoint':
        promote();
        if (closeSent) resolveFinish();
        break;
      case 'TranscriptError':
      case 'error': {
        const detail = message.type === 'error' ? message.message : message.description ?? message.error_code;
        const reason = `Anthropic transcription failed: ${typeof detail === 'string' && detail ? detail : 'unknown error'}.`;
        // While finishing, keep what was transcribed; otherwise the recording fails.
        if (settleFinish) resolveFinish();
        else events.error(reason);
        break;
      }
    }
  });
  socket.addEventListener('close', (event: CloseEvent) => {
    if (settleFinish) { resolveFinish(); return; }
    const wasClosed = closed;
    release();
    if (!wasClosed && opened && event.code !== 1000 && event.code !== 1005) {
      events.error(`Anthropic speech connection closed (code ${event.code}${event.reason ? `: ${event.reason}` : ''}).`);
    }
  });

  return {
    write(pcm) {
      if (closed || closeSent) throw new Error('Transcriber is closed.');
      socket.send(pcm);
    },
    finish() {
      if (finishing) return finishing;
      finishing = new Promise<string>((resolve, reject) => {
        if (closed) { promote(); resolve(text()); return; }
        settleFinish = resolve;
        rejectFinish = reject;
        closeSent = true;
        socket.send(CLOSE_STREAM);
        noData = setTimeout(resolveFinish, dependencies.noDataMs ?? NO_DATA_MS);
        safety = setTimeout(resolveFinish, dependencies.safetyMs ?? SAFETY_MS);
      });
      return finishing;
    },
    close() {
      rejectFinish?.(new Error('Transcriber is closed.'));
      settleFinish = rejectFinish = undefined;
      release();
    },
  };
}

export const anthropicBackend: BackendDefinition<AnthropicOptions> = {
  validate: parseAnthropicOptions,
  open: (options, events, signal) => anthropicTranscriber(options, events, signal),
};
