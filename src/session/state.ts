import { RawData, WebSocket } from "ws";
import { Channel } from '../agentConfigs/context';
import type { LiveSession } from '../voice/liveSession';

// Mirror of the Session shape used by the current sessionManager
export type ConversationItem =
  | {
      type: 'user' | 'assistant';
      content: string;
      timestamp: number;
      channel: Channel;
      supervisor?: boolean;
    }
  | {
      type: 'note';
      content: string; // URL to stored note
      title?: string;
      timestamp: number;
      id: string;
    }
  | {
      type: 'thoughtflow';
      session_id: string;
      json_path: string;
      d2_path: string;
      url_json: string;
      url_d2: string;
      url_d2_raw: string;
      url_d2_viewer: string;
      timestamp: number;
    };

export interface Session {
  twilioConn?: WebSocket;
  browserConn?: WebSocket;
  frontendConn?: WebSocket;
  chatConn?: WebSocket;
  modelConn?: WebSocket; // Raw WebSocket for voice
  voiceProtocol?: 'realtime' | 'live';
  liveVoiceSession?: LiveSession;
  textModelConn?: WebSocket; // OpenAI SDK WebSocket for text
  openaiClient?: any; // typed in channel modules
  voiceTuning?: {
    mode: 'normal' | 'noisy';
    turnDetection?: {
      type?: 'server_vad' | 'semantic_vad' | 'none';
      threshold?: number;
      prefix_padding_ms?: number;
      silence_duration_ms?: number;
      [key: string]: any;
    };
    bargeInGraceMs?: number; // DEPRECATED — barge-in grace removed
    updatedAtMs?: number;
  };
  streamSid?: string;
  // True while a model response is generating (set on first audio delta of a response,
  // cleared on response.audio.done / response.output_item.done / response.done / speech_started).
  // Used by memory injection logic to decide whether to inject via session.update or shadow turn.
  responseStartTimestamp?: number;
  latestMediaTimestamp?: number;
  openAIApiKey?: string;
  conversationHistory?: ConversationItem[];
  previousResponseId?: string; // For Responses API conversation tracking
  // Replacement input returned by an explicit Responses compaction. Consumed only
  // after the next Responses turn succeeds so a failed request cannot lose context.
  pendingCompactedInput?: any[];
  contextCapsule?: {
    text: string;
    throughTimestampMs: number;
    updatedAtMs: number;
    source: 'responses_compaction' | 'token_threshold' | 'realtime_threshold' | 'manual_compaction';
  };
  contextCompactionInFlight?: boolean;
  latestContextCompaction?: {
    atMs: number;
    channel: Channel;
    protocol: 'responses' | 'realtime';
    source: 'automatic' | 'manual';
  };
  latestModelUsage?: {
    channel: Channel;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedTokens: number;
    recordedAtMs: number;
  };
  // Sticky conversation tracking for web chat: reuse an open conversation until explicitly finalized
  currentConversationId?: string;
  // Current collapsible activity burst within the long-lived conversation timeline.
  currentActivitySpanId?: string;
  currentActivitySpanKind?: 'user' | 'voice' | 'inner';
  currentActivitySpanChannel?: string;
  currentActivitySpanConversationId?: string;
  // Track the most recent assistant step to link subsequent user turns in ThoughtFlow
  lastAssistantStepId?: string;
  // Track the most recent user step to link assistant responses in ThoughtFlow
  lastUserStepId?: string;
  waitingForTool?: boolean;
  // Minimal in-flight chat request tracking
  currentRequest?: {
    id: string;
    channel: Channel;
    canceled?: boolean;
    startedAt: number;
  };
  // ThoughtFlow session tracking (v1 file-based persistence)
  thoughtflow?: {
    sessionId?: string;
    startedAt?: number;
    jsonlPath?: string;
  };
  // Pre-fetched memory retrieval promise for voice (started on speech_started, awaited on transcript)
  pendingMemoryPromise?: Promise<string | null>;
  // Context from the triggering conversation when call_user initiates an outbound call
  outboundCallContext?: {
    conversationId?: string;
    recentTurns: Array<{ role: string; content: string }>;
  };
}

// Singleton session state
export let session: Session = {};

export function parseMessage(data: RawData): any {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

export function jsonSend(ws: WebSocket | undefined, obj: unknown) {
  if (!isOpen(ws)) return;
  ws.send(JSON.stringify(obj));
}

export function isOpen(ws?: WebSocket): ws is WebSocket {
  return !!ws && ws.readyState === WebSocket.OPEN;
}

export function cleanupConnection(ws?: WebSocket) {
  if (isOpen(ws)) ws.close();
}

export function closeModel() {
  const connection = session.modelConn;
  const liveVoiceSession = session.liveVoiceSession;
  session.modelConn = undefined;
  session.voiceProtocol = undefined;
  session.liveVoiceSession = undefined;
  session.waitingForTool = false;
  session.responseStartTimestamp = undefined;
  if (liveVoiceSession) liveVoiceSession.close();
  else if (connection && connection.readyState !== WebSocket.CLOSED && connection.readyState !== WebSocket.CLOSING) {
    connection.close();
  }
  if (!session.twilioConn && !session.browserConn && !session.frontendConn) {
    // Release channel resources without severing the long-lived relationship timeline.
    const continuity: Partial<Session> = {
      thoughtflow: session.thoughtflow,
      currentConversationId: session.currentConversationId,
      currentActivitySpanId: session.currentActivitySpanId,
      currentActivitySpanKind: session.currentActivitySpanKind,
      currentActivitySpanChannel: session.currentActivitySpanChannel,
      currentActivitySpanConversationId: session.currentActivitySpanConversationId,
      conversationHistory: session.conversationHistory,
      previousResponseId: session.previousResponseId,
      pendingCompactedInput: session.pendingCompactedInput,
      contextCapsule: session.contextCapsule,
      contextCompactionInFlight: session.contextCompactionInFlight,
      latestContextCompaction: session.latestContextCompaction,
      latestModelUsage: session.latestModelUsage,
      lastAssistantStepId: session.lastAssistantStepId,
      lastUserStepId: session.lastUserStepId,
    };
    session = {};
    for (const [key, value] of Object.entries(continuity)) {
      if (value !== undefined) (session as any)[key] = value;
    }
  }
}

export function closeAllConnections() {
  if (session.twilioConn) {
    session.twilioConn.close();
    session.twilioConn = undefined;
  }
  if (session.browserConn) {
    session.browserConn.close();
    session.browserConn = undefined;
  }
  closeModel();
  if (session.frontendConn) {
    session.frontendConn.close();
    session.frontendConn = undefined;
  }
  session.streamSid = undefined;
  session.responseStartTimestamp = undefined;
  session.latestMediaTimestamp = undefined;
}
