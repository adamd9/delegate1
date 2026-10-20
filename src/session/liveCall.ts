import { randomUUID } from 'crypto';
import { WebSocket } from 'ws';
import { getAgent } from '../agentConfigs';
import { contextInstructions, getTimeContext } from '../agentConfigs/context';
import { getAgentPersonality } from '../agentConfigs/prompts';
import { configService } from '../config';
import { addConversationEvent } from '../db/sqlite';
import { appendEvent, ThoughtFlowStepType } from '../observability/thoughtflow';
import { runSingleToolCall } from '../tools/orchestrators/runToolCalls';
import { getSchemasForAgent } from '../tools/registry';
import { LiveSession, type LiveSessionOptions } from '../voice/liveSession';
import { chatClients, logsClients } from '../ws/clients';
import { buildRealtimeGreetingInstruction } from './call';
import { buildContinuityContext, normalizeTokenUsage } from './contextPolicy';
import { closeActivitySpan } from '../timeline/activity';
import { memoryModule, type ContextTurn } from '../memory';
import { getMemoryConfig } from '../memory/memoryConfig';
import { session, isOpen, jsonSend, closeModel } from './state';

export function establishLiveModelConnection(
  channel: 'browser' | 'phone',
  connect: (url: string, options: { headers: { Authorization: string } }) => WebSocket
    = (url, options) => new WebSocket(url, options),
): LiveSession | undefined {
  const transport = channel === 'phone' ? session.twilioConn : session.browserConn;
  const streamSid = channel === 'phone' ? session.streamSid : undefined;
  if (!isOpen(transport) || !session.openAIApiKey || session.modelConn) return;
  if (channel === 'phone' && !streamSid) throw new Error('Cannot start phone GPT-Live without a Twilio stream ID');
  const state = session;
  const conversationId = state.currentConversationId;
  if (!conversationId) throw new Error('Cannot start GPT-Live without a conversation');
  const history = state.conversationHistory || (state.conversationHistory = []);
  const base = getAgent('base');
  const outboundContext = channel === 'phone' ? state.outboundCallContext : undefined;
  const outboundHistory = outboundContext?.recentTurns.length
    ? `[Outbound call context - you initiated this call to continue this exchange]\n${outboundContext.recentTurns
      .map(turn => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.content}`).join('\n')}\n\n`
    : '';
  const continuity = outboundHistory + buildContinuityContext(state);
  const backendInstructions = [
    continuity,
    contextInstructions({ channel: 'voice', ...getTimeContext() }),
    base.instructions,
  ].join('\n');
  const configuration: LiveSessionOptions['configuration'] = {
    model: 'gpt-live-1',
    store: false,
    instructions: [
      getAgentPersonality(),
      'Keep spoken replies brief and conversational. Listen while speaking and let the caller redirect you.',
      'Delegate requests needing reasoning, current information, personal memory, tools, or actions to the backend. Never claim an action succeeded without its result.',
      'The backend owns business rules and confirmations. Do not invent results or repeat an action already completed.',
    ].join('\n'),
    input: [{
      type: 'message', role: 'developer',
      content: [{ type: 'input_text', text: `${continuity}${buildRealtimeGreetingInstruction(Boolean(outboundHistory))} Begin now, then pause to listen.` }],
    }],
    audio: {
      format: channel === 'phone'
        ? { type: 'audio/pcmu', rate: 8000 }
        : { type: 'audio/pcm', rate: 24000 },
      output: { voice: configService.get('LIVE_VOICE') || 'marin' },
    },
    delegation: {
      type: 'responses',
      responses: {
        model: configService.get('LIVE_BACKEND_MODEL') || base.textModel || 'gpt-5-mini',
        instructions: backendInstructions,
        tools: getSchemasForAgent('base').filter(tool => tool.name !== 'set_voice_noise_mode'),
        parallel_tool_calls: false,
      },
    },
  };
  const socket = connect('wss://api.openai.com/v1/live/sessions', {
    headers: { Authorization: `Bearer ${state.openAIApiKey}` },
  });
  state.modelConn = socket;
  state.voiceProtocol = 'live';
  const broadcast = (event: Record<string, unknown>) => {
    for (const client of new Set([...chatClients, ...logsClients])) jsonSend(client, event);
  };
  const live = new LiveSession({
    socket, configuration,
    executeTool: async call => {
      if (session.modelConn !== socket) throw new Error('Live session is no longer active');
      return runSingleToolCall(call, { mode: 'voice', logsClients, confirm: false });
    },
    onReady: () => {
      state.previousResponseId = undefined;
      state.pendingCompactedInput = undefined;
      console.info('[voice][live] Session ready', {
        channel, model: configuration.model, backendModel: configuration.delegation.responses.model,
      });
      if (channel === 'browser') jsonSend(transport, { event: 'voice.ready', provider: 'live', model: configuration.model });
      if (outboundContext && state.outboundCallContext === outboundContext) state.outboundCallContext = undefined;
    },
    onAudio: audio => {
      jsonSend(transport, { event: 'media', ...(streamSid ? { streamSid } : {}), media: { payload: audio } });
    },
    onTranscriptDelta: fragment => {
      addConversationEvent({
        conversation_id: conversationId, kind: 'live_transcript_delta',
        payload: { ...fragment, channel: 'voice', transport: channel },
      });
    },
    onTranscript: segment => {
      const timestamp = Date.now();
      history.push({ type: segment.role, content: segment.text, timestamp, channel: 'voice' });
      addConversationEvent({
        conversation_id: conversationId,
        kind: segment.role === 'user' ? 'message_user' : 'message_assistant',
        payload: {
          text: segment.text, channel: 'voice', protocol: 'live',
          start_ms: segment.startMs, end_ms: segment.endMs, segment: true,
        },
        created_at_ms: timestamp,
      });
      const id = `live_${randomUUID()}`;
      broadcast({
        type: 'conversation.item.created', conversation_id: conversationId, timestamp,
        item: {
          id, type: 'message', role: segment.role, channel: 'voice',
          content: [{ type: 'text', text: segment.text }],
        },
      });
      appendEvent({
        type: 'step.started', conversation_id: conversationId, step_id: id,
        label: segment.role === 'user' ? ThoughtFlowStepType.UserMessage : ThoughtFlowStepType.AssistantMessage,
        payload: { content: segment.text, protocol: 'live', segment: true }, timestamp,
      });
      appendEvent({ type: 'step.completed', conversation_id: conversationId, step_id: id, timestamp });
      if (segment.role === 'user' && session.modelConn === socket) {
        const injectMemories = (memories: string | null | undefined) => {
          if (memories && session.modelConn === socket) live.addMemoryContext(memories);
        };
        const conversationHistory: ContextTurn[] = history
          .filter((turn): turn is Extract<typeof turn, { type: 'user' | 'assistant' }> =>
            turn.type === 'user' || turn.type === 'assistant')
          .map(turn => ({ role: turn.type, text: turn.content }));
        void memoryModule.retrieveWithLate(segment.text, {
          timeoutMs: getMemoryConfig().retrieve_timeout_ms,
          conversationHistory,
          onLateArrival: result => injectMemories(result.memories || result.newMemories),
        }).then(result => injectMemories(result.memories)).catch(error => {
          const message = 'Memory retrieval failed; the Live conversation can continue.';
          console.warn('[voice][live] Memory retrieval failed', error);
          if (channel === 'browser') jsonSend(transport, { event: 'voice.error', message });
          broadcast({ type: 'chat.error', error: message, channel: 'voice', timestamp: Date.now() });
        });
      }
    },
    onUsage: (usage, final) => {
      addConversationEvent({
        conversation_id: conversationId, kind: 'live_usage',
        payload: { protocol: 'live', transport: channel, usage, final, cumulative: true },
      });
      console.info('[voice][live] Voice usage', { usage, final });
    },
    onBackendUsage: response => {
      const usage = normalizeTokenUsage(response.usage);
      if (!usage) return;
      if (session.modelConn === socket) {
        state.latestModelUsage = { channel: 'voice', ...usage, recordedAtMs: Date.now() };
      }
      const event = {
        conversation_id: conversationId, channel: 'voice', protocol: 'live_backend',
        response_id: response.id, ...usage,
      };
      addConversationEvent({ conversation_id: conversationId, kind: 'model_usage', payload: event });
      broadcast({ type: 'context.usage', ...event, timestamp: Date.now() });
    },
    onToolActivity: active => {
      if (session.modelConn === socket) state.waitingForTool = active;
    },
    onError: message => {
      console.error('[voice][live]', message);
      if (channel === 'browser') jsonSend(transport, { event: 'voice.error', message });
      broadcast({ type: 'chat.error', error: message, channel: 'voice', timestamp: Date.now() });
    },
    onClose: () => {
      if (session.modelConn !== socket) return;
      state.waitingForTool = false;
      state.liveVoiceSession = undefined;
      closeModel();
      closeActivitySpan(conversationId, 'voice_ended');
      transport.close();
    },
  });
  state.liveVoiceSession = live;
  return live;
}
