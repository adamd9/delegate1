import assert from 'assert';
import { once } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket, WebSocketServer } from 'ws';
import { LiveSession, type LiveSessionOptions, type LiveTranscript } from '../../src/voice/liveSession';

type SentEvent = {
  type?: string;
  event?: string;
  audio?: string;
  session?: LiveSessionOptions['configuration'];
  item?: { call_id: string; output: string };
  content?: string;
  streamSid?: string;
  media?: { payload: string };
};
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(10);
  }
}

function configuration(): LiveSessionOptions['configuration'] {
  return {
    model: 'gpt-live-1', store: false, instructions: 'Speak briefly and delegate actions.',
    input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Greet now.' }] }],
    audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } },
    delegation: {
      type: 'responses',
      responses: {
        model: 'gpt-5-mini', instructions: 'Preserve tool rules.', parallel_tool_calls: false,
        tools: ['first', 'second'].map(name => ({
          type: 'function', name, description: name, parameters: { type: 'object' }, strict: false,
        })),
      },
    },
  };
}

async function localConnection() {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `ws://127.0.0.1:${address.port}`;
  const connection = once(server, 'connection');
  const socket = new WebSocket(url);
  const [peer] = await connection;
  assert(peer instanceof WebSocket);
  const messages: SentEvent[] = [];
  peer.on('message', data => messages.push(JSON.parse(data.toString())));
  if (socket.readyState !== WebSocket.OPEN) await once(socket, 'open');
  return {
    socket, peer, messages, url,
    receive: (event: unknown) => peer.send(JSON.stringify(event)),
    dispose: async () => {
      socket.terminate();
      peer.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function fixture(
  executeTool: LiveSessionOptions['executeTool'] = async () => ({ ok: true }),
  sessionConfiguration = configuration(),
) {
  // Pause the client before open so the production constructor owns the startup.
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const incoming = once(server, 'connection');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: SentEvent[] = [];
  const errors: string[] = [];
  const audio: string[] = [];
  const fragments: LiveTranscript[] = [];
  const segments: LiveTranscript[] = [];
  const usage: Array<{ usage: Record<string, unknown>; final: boolean }> = [];
  const backendUsage: Record<string, unknown>[] = [];
  const toolActivity: boolean[] = [];
  let ready = false;
  let closed = false;
  const live = new LiveSession({
    socket, configuration: sessionConfiguration, executeTool,
    onReady: () => { ready = true; },
    onClose: () => { closed = true; },
    onError: message => errors.push(message),
    onAudio: value => audio.push(value),
    onTranscriptDelta: value => fragments.push(value),
    onTranscript: value => segments.push(value),
    onUsage: (value, final) => usage.push({ usage: value, final }),
    onBackendUsage: response => backendUsage.push(response),
    onToolActivity: active => toolActivity.push(active),
  });
  const [peer] = await incoming;
  assert(peer instanceof WebSocket);
  peer.on('message', data => messages.push(JSON.parse(data.toString())));
  await waitFor(() => messages.some(event => event.type === 'session.start'), 'Live startup');
  return {
    live, socket, peer, messages, errors, audio, fragments, segments, usage, backendUsage, toolActivity,
    isReady: () => ready, isClosed: () => closed,
    receive: (event: unknown) => peer.send(JSON.stringify(event)),
    start: async () => {
      peer.send(JSON.stringify({ type: 'session.started', session: { id: 'live-test' } }));
      await waitFor(() => ready, 'session.started');
    },
    dispose: async () => {
      live.close();
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ type: 'session.closed', usage: { seconds: 0 } }));
      await waitFor(() => closed, 'Live shutdown');
      socket.terminate();
      peer.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function testAudioTranscriptsAndShutdown() {
  const f = await fixture();
  try {
    assert.strictEqual(f.live.sendAudio('AAAA'), true, 'Opening audio is buffered until session.started');
    assert.strictEqual(f.messages.some(event => event.type === 'session.input_audio.append'), false);
    const start = f.messages.find(event => event.type === 'session.start');
    assert.deepStrictEqual(start?.session, configuration());
    await f.start();
    assert.strictEqual(f.live.sendAudio('AQACAA=='), true);
    await waitFor(() => f.messages.filter(event => event.type === 'session.input_audio.append').length === 2, 'input audio');
    assert.deepStrictEqual(f.messages.filter(event => event.type === 'session.input_audio.append').map(event => event.audio), ['AAAA', 'AQACAA==']);
    f.receive({ type: 'session.output_audio.delta', delta: 'AQACAA==' });
    f.receive({ type: 'session.input_transcript.delta', delta: 'Please', start_ms: 100, end_ms: 200 });
    f.receive({ type: 'session.output_transcript.delta', delta: 'Sure.', start_ms: 120, end_ms: 250 });
    f.receive({ type: 'session.input_transcript.delta', delta: ' help help', start_ms: 210, end_ms: 350 });
    await waitFor(() => f.audio.length === 1 && f.fragments.length === 3, 'audio and overlapping transcripts');
    assert.deepStrictEqual(f.audio, ['AQACAA==']);
    await waitFor(() => f.segments.length === 2, 'independent transcript display segments');
    assert.deepStrictEqual(f.segments.find(segment => segment.role === 'user'), {
      role: 'user', text: 'Please help help', startMs: 100, endMs: 350,
    });
    assert.strictEqual(f.segments.find(segment => segment.role === 'assistant')?.text, 'Sure.');
    f.live.addMemoryContext('The user prefers concise answers.');
    await waitFor(() => f.messages.some(event => event.type === 'session.thinking.append'), 'Live memory context');
    const update = f.messages.find(event => event.type === 'session.update');
    assert.match(update?.session?.delegation.responses.instructions || '', /Preserve tool rules/);
    assert.strictEqual(update?.session?.audio, undefined, 'Do not send Realtime settings to Live');
    f.receive({ type: 'session.usage.updated', usage: { seconds: 12 } });
    f.receive({ type: 'session.usage.updated', usage: { seconds: 15 } });
    await waitFor(() => f.usage.length === 2, 'cumulative usage');
    assert.strictEqual(f.usage[1].usage.seconds, 15);
    f.live.close();
    assert.strictEqual(f.live.sendAudio('AAAA'), false);
    await waitFor(() => f.messages.some(event => event.type === 'session.close'), 'graceful close request');
    assert.strictEqual(f.isClosed(), false, 'Wait for final usage before releasing the connection');
    f.receive({ type: 'session.closed', usage: { seconds: 16 } });
    await waitFor(f.isClosed, 'final usage');
    assert.deepStrictEqual(f.usage[2], { usage: { seconds: 16 }, final: true });
    assert.deepStrictEqual(f.errors, []);
  } finally {
    await f.dispose();
  }
}

async function testPhoneStartupBufferLimit() {
  const config = configuration();
  config.audio.format = { type: 'audio/pcmu', rate: 8000 };
  const f = await fixture(undefined, config);
  try {
    assert.strictEqual(f.live.sendAudio(Buffer.alloc(40_000, 0xff).toString('base64')), true);
    assert.strictEqual(f.live.sendAudio(Buffer.from([0xff]).toString('base64')), false);
    await waitFor(f.isClosed, 'startup buffer overflow cleanup');
    assert(f.errors.some(message => message.includes('five-second buffer')));
    assert.strictEqual(f.messages.some(event => event.type === 'session.input_audio.append'), false);
  } finally {
    await f.dispose();
  }
}

async function testToolContinuation() {
  const executed: string[] = [];
  let releaseFirst = () => {};
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const f = await fixture(async call => {
    executed.push(call.name);
    if (call.name === 'first') await firstGate;
    return { result: call.name };
  });
  try {
    await f.start();
    const nested = (event: unknown) => f.receive({ type: 'response.event', delegation_id: 'delegation-1', event });
    nested({ type: 'response.created', response: { id: 'response-1' } });
    const call = (name: string, id: string) => ({
      type: 'response.output_item.done', response_id: 'response-1',
      item: { type: 'function_call', name, call_id: id, arguments: '{}' },
    });
    nested(call('first', 'call-1'));
    nested(call('first', 'call-1'));
    nested(call('second', 'call-2'));
    nested({ type: 'response.completed', response: { id: 'response-1', output: [], usage: { input_tokens: 5, output_tokens: 2 } } });
    await waitFor(() => executed.length === 1, 'first tool');
    assert.strictEqual(f.messages.filter(event => event.type === 'response.create').length, 0);
    releaseFirst();
    await waitFor(() => f.messages.some(event => event.type === 'response.create'), 'tool continuation');
    assert.deepStrictEqual(executed, ['first', 'second'], 'Execute each authorized call once and sequentially');
    const outputs = f.messages.filter(event => event.type === 'response.item.create');
    assert.deepStrictEqual(outputs.map(event => event.item?.call_id), ['call-1', 'call-2']);
    assert.deepStrictEqual(outputs.map(event => JSON.parse(event.item?.output || 'null')), [{ result: 'first' }, { result: 'second' }]);
    assert.strictEqual(f.messages.filter(event => event.type === 'response.create').length, 1);
    assert.strictEqual(f.messages.some(event => event.type === 'conversation.item.create'), false);
    assert.strictEqual(f.backendUsage.length, 1);
    assert.strictEqual(f.toolActivity[f.toolActivity.length - 1], false);
    assert.deepStrictEqual(f.errors, []);
  } finally {
    releaseFirst();
    await f.dispose();
  }
}

async function testRejectedAndFailedTools() {
  let executed = 0;
  const f = await fixture(async () => { executed++; throw new Error('Expected handler failure'); });
  try {
    await f.start();
    f.receive({
      type: 'response.event', delegation_id: 'd',
      event: { type: 'response.created', response: { id: 'r' } },
    });
    for (const [name, args, id] of [
      ['not-allowed', '{}', 'c1'], ['first', '[]', 'c2'], ['second', '{}', 'c3'],
    ]) {
      f.receive({
        type: 'response.event', delegation_id: 'd',
        event: { type: 'response.output_item.done', item: { type: 'function_call', name, arguments: args, call_id: id } },
      });
    }
    f.receive({ type: 'response.event', delegation_id: 'd', event: { type: 'response.completed', response: { id: 'r' } } });
    await waitFor(() => f.messages.filter(event => event.type === 'response.item.create').length === 3, 'explicit tool failures');
    assert.strictEqual(executed, 1);
    assert.strictEqual(f.errors.length, 3);
    for (const event of f.messages.filter(event => event.type === 'response.item.create')) {
      assert.strictEqual(typeof JSON.parse(event.item?.output || '{}').error, 'string');
    }
  } finally {
    await f.dispose();
  }
}

async function testErrorsAndStaleWork() {
  const f = await fixture();
  try {
    await f.start();
    f.receive({ type: 'error', error: { code: 'responses_validation_failed', message: 'Backend model unavailable' } });
    await waitFor(() => f.errors.length > 0, 'API error notification');
    assert.match(f.errors[0], /Backend model unavailable/);
    assert.strictEqual(f.live.sendAudio('AAAA'), false, 'Do not continue after configuration rejection');
  } finally {
    await f.dispose();
  }

  const disconnected = await fixture();
  try {
    await disconnected.start();
    disconnected.peer.close();
    await waitFor(disconnected.isClosed, 'unexpected disconnect');
    assert(disconnected.errors.some(message => message.includes('final voice usage is unconfirmed')));
    assert.strictEqual(disconnected.usage.some(update => update.final), false);
  } finally {
    await disconnected.dispose();
  }

  const failedBackend = await fixture();
  try {
    await failedBackend.start();
    failedBackend.receive({
      type: 'response.event', delegation_id: 'd',
      event: { type: 'response.failed', response: { id: 'failed', error: { message: 'Access denied' } } },
    });
    await waitFor(() => failedBackend.errors.length > 0, 'failed backend notification');
    assert.match(failedBackend.errors[0], /Access denied/);
  } finally {
    await failedBackend.dispose();
  }

  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  const stale = await fixture(async () => { started = true; await gate; return 'late result'; });
  try {
    await stale.start();
    stale.receive({ type: 'response.event', delegation_id: 'd', event: { type: 'response.created', response: { id: 'r' } } });
    stale.receive({
      type: 'response.event', delegation_id: 'd',
      event: { type: 'response.output_item.done', item: { type: 'function_call', name: 'first', call_id: 'late', arguments: '{}' } },
    });
    stale.receive({ type: 'response.event', delegation_id: 'd', event: { type: 'response.completed', response: { id: 'r' } } });
    await waitFor(() => started, 'long-running tool');
    stale.live.close();
    release();
    await delay(50);
    assert.strictEqual(stale.messages.some(event => event.type === 'response.item.create'), false);
    assert.strictEqual(stale.messages.some(event => event.type === 'response.create'), false);
  } finally {
    release();
    await stale.dispose();
  }
}

async function testChannelIntegration() {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'delegate-live-test-'));
  process.env.RUNTIME_DATA_DIR = runtimeDir;
  const { configService } = await import('../../src/config');
  const sqlite = await import('../../src/db/sqlite');
  const state = await import('../../src/session/state');
  const { getRealtimeVoiceModel, isBrowserLiveEnabled, isPhoneLiveEnabled } = await import('../../src/voice/voiceConfig');
  const { establishLiveModelConnection } = await import('../../src/session/liveCall');
  const { processBrowserCallEvent } = await import('../../src/session/browserCall');
  const { processRealtimeCallEvent, establishCallSocket } = await import('../../src/session/call');
  const { ensureSession, appendEvent } = await import('../../src/observability/thoughtflow');
  const { registerTools, registerAgent } = await import('../../src/tools/registry');
  const { registerOpenAiSessionRoute } = await import('../../src/server/routes/openaiSession');
  const express = (await import('express')).default;
  const browser = await localConnection();
  const backend = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(backend, 'listening');
  const address = backend.address();
  assert(address && typeof address !== 'string');
  const backendUrl = `ws://127.0.0.1:${address.port}`;
  let peer: WebSocket | undefined;
  let thoughtflowPath: string | undefined;
  try {
    configService.set('SESSION_IDLE_TIMEOUT_MINUTES', '0');
    assert.strictEqual(isBrowserLiveEnabled(), false);
    assert.strictEqual(isPhoneLiveEnabled(), false);
    assert.strictEqual(getRealtimeVoiceModel(), 'gpt-realtime-2');
    configService.set('REALTIME_MODEL', 'gpt-realtime-1.5');
    assert.strictEqual(getRealtimeVoiceModel(), 'gpt-realtime-1.5');
    configService.set('BROWSER_LIVE_ENABLED', 'false');
    assert.strictEqual(isBrowserLiveEnabled(), false);
    configService.set('BROWSER_LIVE_ENABLED', 'true');
    assert.strictEqual(isBrowserLiveEnabled(), true);
    assert.strictEqual(isPhoneLiveEnabled(), false, 'Browser Live does not opt phone calls into Live');
    configService.set('PHONE_LIVE_ENABLED', 'true');
    assert.strictEqual(isPhoneLiveEnabled(), true);
    configService.set('PHONE_LIVE_ENABLED', 'false');
    assert.strictEqual(getRealtimeVoiceModel(), 'gpt-realtime-1.5', 'Phone selection is independent of Live');
    configService.set('OPENAI_API_KEY', 'test-key-not-a-credential', true);
    const app = express();
    registerOpenAiSessionRoute(app);
    const http = app.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const httpAddress = http.address();
    assert(httpAddress && typeof httpAddress !== 'string');
    const originalFetch = global.fetch;
    global.fetch = async (input, init) => {
      if (input === 'https://api.openai.com/v1/realtime/sessions') {
        assert.strictEqual(JSON.parse(String(init?.body)).model, 'gpt-realtime-1.5');
        return Response.json({ client_secret: { value: 'test-ephemeral-token' } });
      }
      return originalFetch(input, init);
    };
    try {
      const token = await originalFetch(`http://127.0.0.1:${httpAddress.port}/api/session`);
      assert.strictEqual(token.status, 200);
      assert.deepStrictEqual(await token.json(), { client_secret: { value: 'test-ephemeral-token' } });
    } finally {
      global.fetch = originalFetch;
      await new Promise<void>(resolve => http.close(() => resolve()));
    }
    configService.set('LIVE_VOICE', 'quartz');
    configService.set('LIVE_BACKEND_MODEL', 'test-backend');
    let testToolCalls = 0;
    registerTools('test', [{
      name: 'test_tool', description: 'A harmless test', parameters: { type: 'object' },
      origin: 'local', tags: [], handler: async () => { testToolCalls++; return 'done'; },
    }]);
    registerAgent('base', { allowNames: ['test_tool'] });
    const s = state.session;
    s.browserConn = browser.socket;
    s.openAIApiKey = 'test-key-not-a-credential';
    s.conversationHistory = [{ type: 'user', content: 'Remember the blue bicycle.', timestamp: 1, channel: 'text' }];
    s.currentConversationId = 'live-integration-conversation';
    thoughtflowPath = ensureSession().jsonlPath;
    appendEvent({ type: 'conversation.started', conversation_id: s.currentConversationId, channel: 'voice', started_at: new Date().toISOString() });
    const incoming = once(backend, 'connection');
    const live = establishLiveModelConnection('browser', (url, options) => {
      assert.strictEqual(url, 'wss://api.openai.com/v1/live/sessions');
      assert.strictEqual(options.headers.Authorization, 'Bearer test-key-not-a-credential');
      return new WebSocket(backendUrl);
    });
    assert(live);
    [peer] = await incoming;
    assert(peer instanceof WebSocket);
    const messages: SentEvent[] = [];
    peer.on('message', data => messages.push(JSON.parse(data.toString())));
    await waitFor(() => messages.some(event => event.type === 'session.start'), 'integrated Live startup');
    const config = messages[0].session;
    assert.strictEqual(config?.model, 'gpt-live-1');
    assert.strictEqual(config?.audio.output.voice, 'quartz');
    assert.strictEqual(config?.delegation.responses.model, 'test-backend');
    assert.match(config?.delegation.responses.instructions || '', /blue bicycle/);
    assert.match(config?.input[0].content[0].text || '', /blue bicycle/);
    assert.deepStrictEqual(config?.delegation.responses.tools.map(tool => tool.name), ['test_tool']);
    assert.strictEqual(s.voiceProtocol, 'live');
    peer.send(JSON.stringify({ type: 'session.started', session: { id: 'integration' } }));
    await waitFor(() => browser.messages.some(event => event.event === 'voice.ready'), 'browser ready notice');
    configService.set('BROWSER_LIVE_ENABLED', 'false');
    processBrowserCallEvent(Buffer.from(JSON.stringify({ event: 'media', media: { payload: 'AAAA', timestamp: 1 } })));
    await waitFor(() => messages.some(event => event.type === 'session.input_audio.append'), 'browser-to-Live audio');
    processBrowserCallEvent(Buffer.from(JSON.stringify({ event: 'voice_settings', settings: { mode: 'noisy' } })));
    await waitFor(() => browser.messages.some(event => event.event === 'voice_settings_ack'), 'unsupported VAD notice');
    assert.strictEqual(messages.some(event => event.type === 'session.update'), false);
    peer.send(JSON.stringify({ type: 'session.output_transcript.delta', delta: 'The bicycle is blue.', start_ms: 100, end_ms: 500 }));
    peer.send(JSON.stringify({ type: 'session.usage.updated', usage: { seconds: 2 } }));
    await waitFor(() => sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM conversation_events WHERE kind='live_transcript_delta'").get().n === 1, 'durable original fragment');
    const oldSocket = s.modelConn;
    state.closeModel();
    assert.strictEqual(s.liveVoiceSession, undefined);
    assert.strictEqual(s.voiceProtocol, undefined);
    assert.strictEqual(oldSocket?.readyState, WebSocket.OPEN, 'Old Live socket stays open to collect final usage');
    await waitFor(() => messages.some(event => event.type === 'session.close'), 'integrated graceful close');
    assert(s.conversationHistory.some(turn => turn.type === 'assistant' && turn.content === 'The bicycle is blue.'));
    assert.strictEqual(sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM conversation_events WHERE kind='message_assistant'").get().n, 1);
    s.modelConn = browser.socket;
    s.voiceProtocol = 'realtime';
    peer.send(JSON.stringify({ type: 'session.closed', usage: { seconds: 3 } }));
    await waitFor(() => sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM conversation_events WHERE kind='live_usage'").get().n === 2, 'persisted final voice usage');
    assert.strictEqual(browser.socket.readyState, WebSocket.OPEN, 'Stale Live cleanup must not close a replacement browser');
    assert.strictEqual(s.modelConn, browser.socket, 'Stale Live cleanup must not close the replacement model');
    assert.strictEqual(s.voiceProtocol, 'realtime');
    s.modelConn = undefined;
    s.voiceProtocol = undefined;

    async function exercisePhone(outbound: boolean) {
      state.closeAllConnections();
      const phone = await localConnection();
      let model: WebSocket | undefined;
      const streamSid = outbound ? 'MZ-outbound-test' : 'MZ-inbound-test';
      try {
        const phoneState = state.session;
        establishCallSocket(phone.socket, 'test-key-not-a-credential');
        phoneState.previousResponseId = 'text-before-phone';
        phoneState.pendingCompactedInput = [{ type: 'message', role: 'user', content: 'Earlier text' }];
        configService.set('PHONE_LIVE_ENABLED', 'true');
        configService.set('BROWSER_LIVE_ENABLED', 'false');
        if (outbound) {
          phoneState.outboundCallContext = {
            conversationId: 'live-integration-conversation',
            recentTurns: [{ role: 'user', content: 'Please call me about the green bicycle.' }],
          };
        }
        const connected = once(backend, 'connection');
        processRealtimeCallEvent(Buffer.from(JSON.stringify({
          event: 'start', start: {
            streamSid, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
          },
        })), channel => {
          assert.strictEqual(channel, 'phone');
          return establishLiveModelConnection(channel, () => new WebSocket(backendUrl));
        });
        assert.strictEqual(phoneState.voiceProtocol, 'live', 'The Twilio start handler must select Live');
        const openingAudio = Buffer.from([0xff, 0x80, 0x11]).toString('base64');
        processRealtimeCallEvent(Buffer.from(JSON.stringify({
          event: 'media', media: { track: 'inbound', timestamp: 0, payload: openingAudio },
        })));
        [model] = await connected;
        assert(model instanceof WebSocket);
        const events: SentEvent[] = [];
        model.on('message', data => events.push(JSON.parse(data.toString())));
        await waitFor(() => events.some(event => event.type === 'session.start'), 'phone Live startup');
        const callConfig = events.find(event => event.type === 'session.start')?.session;
        assert.deepStrictEqual(callConfig?.audio.format, { type: 'audio/pcmu', rate: 8000 });
        assert.strictEqual(callConfig?.audio.output.voice, 'quartz');
        assert.strictEqual(callConfig?.delegation.responses.model, 'test-backend');
        assert.strictEqual(events.some(event => event.type === 'session.input_audio.append'), false);
        if (outbound) {
          assert.match(callConfig?.input[0].content[0].text || '', /You called the user as a follow-up/);
          assert.match(callConfig?.input[0].content[0].text || '', /green bicycle/);
          assert.match(callConfig?.delegation.responses.instructions || '', /green bicycle/);
          assert(phoneState.outboundCallContext, 'Retain outbound context until Live startup succeeds');
        } else {
          assert.doesNotMatch(callConfig?.input[0].content[0].text || '', /You called the user as a follow-up/);
        }
        model.send(JSON.stringify({ type: 'session.started', session: { id: streamSid } }));
        await waitFor(() => events.some(event => event.type === 'session.input_audio.append'), 'buffered opening phone audio');
        assert.strictEqual(events.find(event => event.type === 'session.input_audio.append')?.audio, openingAudio);
        assert.strictEqual(phoneState.previousResponseId, undefined, 'Next text turn must rebuild context with the phone conversation');
        assert.strictEqual(phoneState.pendingCompactedInput, undefined);
        if (outbound) assert.strictEqual(phoneState.outboundCallContext, undefined);
        const outputAudio = Buffer.from([0xf2, 0x09, 0x77]).toString('base64');
        model.send(JSON.stringify({ type: 'session.output_audio.delta', delta: outputAudio }));
        await waitFor(() => phone.messages.some(event => event.event === 'media'), 'Live-to-Twilio audio');
        assert.deepStrictEqual(phone.messages.find(event => event.event === 'media'), {
          event: 'media', streamSid, media: { payload: outputAudio },
        }, 'Pass mu-law bytes through unchanged with the correct stream ID');
        assert.strictEqual(phone.messages.some(event => event.event === 'voice.ready' || event.event === 'voice.error'), false);
        configService.set('PHONE_LIVE_ENABLED', 'false');
        processRealtimeCallEvent(Buffer.from(JSON.stringify({
          event: 'media', media: { track: 'inbound', timestamp: 1, payload: outputAudio },
        })));
        await waitFor(() => events.filter(event => event.type === 'session.input_audio.append').length === 2, 'active phone protocol stays pinned');
        assert.strictEqual(events.some(event => event.type === 'input_audio_buffer.append'), false);
        const responseId = `response-${streamSid}`;
        const nested = (event: unknown) => model?.send(JSON.stringify({ type: 'response.event', delegation_id: streamSid, event }));
        nested({ type: 'response.created', response: { id: responseId } });
        nested({
          type: 'response.output_item.done', response_id: responseId,
          item: { type: 'function_call', name: 'test_tool', call_id: `call-${streamSid}`, arguments: '{}' },
        });
        nested({ type: 'response.completed', response: { id: responseId, usage: { input_tokens: 5, output_tokens: 2 } } });
        await waitFor(() => events.some(event => event.type === 'response.item.create'), 'phone tool result');
        assert.strictEqual(JSON.parse(events.find(event => event.type === 'response.item.create')?.item?.output || 'null'), 'done');
        assert.strictEqual(events.filter(event => event.type === 'response.create').length, 1);
        model.send(JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Phone result confirmed.', start_ms: 10, end_ms: 50 }));
        const beforeFragments = sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM conversation_events WHERE kind='live_transcript_delta'").get().n;
        await waitFor(() => sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM conversation_events WHERE kind='live_transcript_delta'").get().n > beforeFragments, 'durable phone transcript');
        if (outbound) {
          phone.peer.close();
        } else {
          processRealtimeCallEvent(Buffer.from(JSON.stringify({ event: 'stop', stop: { streamSid } })));
        }
        await waitFor(() => events.some(event => event.type === 'session.close'), 'phone hangup finalization');
        assert.strictEqual(state.session.twilioConn, undefined);
        assert.strictEqual(state.session.modelConn, undefined);
        assert(state.session.conversationHistory?.some(turn => turn.type === 'assistant' && turn.content === 'Phone result confirmed.'));
        const beforeUsage = sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM conversation_events WHERE kind='live_usage'").get().n;
        model.send(JSON.stringify({ type: 'session.closed', usage: { seconds: 4 } }));
        await waitFor(() => sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM conversation_events WHERE kind='live_usage'").get().n > beforeUsage, 'phone final duration');
      } finally {
        state.closeAllConnections();
        model?.terminate();
        await phone.dispose();
      }
    }

    await exercisePhone(false);
    await exercisePhone(true);
    assert.strictEqual(testToolCalls, 2, 'Both inbound and outbound calls execute existing tools');

    const invalidPhone = await localConnection();
    try {
      state.session.twilioConn = invalidPhone.socket;
      configService.set('PHONE_LIVE_ENABLED', 'true');
      let connected = false;
      processRealtimeCallEvent(Buffer.from(JSON.stringify({
        event: 'start', start: {
          streamSid: 'MZ-invalid-format', mediaFormat: { encoding: 'audio/pcm', sampleRate: 24000, channels: 1 },
        },
      })), () => { connected = true; return undefined; });
      assert.strictEqual(connected, false, 'Reject mismatched audio rather than interpreting PCM as mu-law');
      assert.strictEqual(state.session.twilioConn, undefined);
      assert.strictEqual(state.session.modelConn, undefined);
    } finally {
      state.closeAllConnections();
      await invalidPhone.dispose();
    }

    const realtimePhone = await localConnection();
    const realtimeModel = await localConnection();
    try {
      configService.set('PHONE_LIVE_ENABLED', 'false');
      configService.set('BROWSER_LIVE_ENABLED', 'true');
      const phoneState = state.session;
      phoneState.twilioConn = realtimePhone.socket;
      phoneState.openAIApiKey = 'test-key-not-a-credential';
      phoneState.modelConn = realtimeModel.socket;
      phoneState.voiceProtocol = 'realtime';
      processRealtimeCallEvent(Buffer.from(JSON.stringify({ event: 'start', start: { streamSid: 'MZ-realtime' } })), () => {
        throw new Error('Phone Live must not be selected when its switch is off');
      });
      processRealtimeCallEvent(Buffer.from(JSON.stringify({ event: 'media', media: { timestamp: 0, payload: '////' } })));
      await waitFor(() => realtimeModel.messages.some(event => event.type === 'input_audio_buffer.append'), 'phone Realtime rollback');
      assert.strictEqual(phoneState.voiceProtocol, 'realtime');
      assert.strictEqual(realtimeModel.messages.some(event => event.type === 'session.input_audio.append'), false);
      processRealtimeCallEvent(Buffer.from(JSON.stringify({ event: 'stop' })));
    } finally {
      state.closeAllConnections();
      await realtimePhone.dispose();
      await realtimeModel.dispose();
    }
  } finally {
    state.closeAllConnections();
    peer?.terminate();
    for (const client of backend.clients) client.terminate();
    await new Promise<void>(resolve => backend.close(() => resolve()));
    await browser.dispose();
    sqlite.getDb().close();
    if (thoughtflowPath) rmSync(thoughtflowPath, { force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

async function main() {
  await testAudioTranscriptsAndShutdown();
  await testPhoneStartupBufferLimit();
  await testToolContinuation();
  await testRejectedAndFailedTools();
  await testErrorsAndStaleWork();
  await testChannelIntegration();
  console.log('Live voice: protocol, tools, transcripts, usage, browser and inbound/outbound phone integration passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
