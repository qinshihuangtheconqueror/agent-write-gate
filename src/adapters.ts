import {
  WriteGate,
  computeArgsHash,
  type StagedProposal,
  type WriteAuditReceipt,
  type WriteGateDecision,
} from './writeGate.js';

export type SessionKeyStrategy = 'callSid' | 'callerPhone';

/** Normalizes caller phone numbers to E.164 (returns null for withheld/anonymous IDs). */
export function normalizeCallerPhone(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim();
  if (!s || /anonymous|restricted|unknown|private|client:/i.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  if (!s.startsWith('+') && digits.length === 10) return `+1${digits}`;
  return `+${digits}`;
}

function resolveVoiceSessionId(
  callId: string | undefined,
  callerPhone: string | undefined,
  strategy: SessionKeyStrategy
): string | null {
  if (strategy === 'callerPhone') {
    const normalizedPhone = normalizeCallerPhone(callerPhone);
    if (normalizedPhone) return normalizedPhone;
  }
  const trimmedCallId = (callId ?? '').trim();
  if (trimmedCallId) return trimmedCallId;
  return normalizeCallerPhone(callerPhone);
}

// ---------------------------------------------------------------------------
// 1. Twilio ConversationRelay Adapter
// ---------------------------------------------------------------------------

export type TwilioConversationRelayMessage =
  | {
      type: 'setup';
      callSid: string;
      from?: string;
      to?: string;
      customParameters?: Record<string, string>;
    }
  | {
      type: 'prompt';
      voicePrompt: string;
      lang?: string;
      last?: boolean;
    }
  | {
      type: 'interrupt';
      utteranceUntilInterrupt?: string;
      durationUntilInterruptMs?: number;
    }
  | {
      type: 'dtmf';
      digit: string;
    }
  | {
      type: 'error';
      description?: string;
    };

export interface TwilioTextToken {
  type: 'text';
  token: string;
  last: true;
}

export interface TwilioConversationRelayOptions {
  /** Use `callSid` (per-call) or normalized `callerPhone` (cross-call redial dedup). */
  sessionKeyStrategy?: SessionKeyStrategy;
  now?: () => number;
}

export interface TwilioSessionSnapshot {
  sessionId: string | null;
  callSid: string | null;
  from: string | null;
  lastUtterance: string | null;
  lastUtteranceAtMs: number | null;
  lastReadbackCompletedAtMs: number | null;
  interruptedCount: number;
}

export interface TwilioConversationRelayController {
  handleMessage: (msg: TwilioConversationRelayMessage, receivedAtMs?: number) => TwilioSessionSnapshot;
  /** Records the exact platform/TTS timestamp when the spoken readback finished playing. */
  markReadbackCompleted: (completedAtMs?: number) => TwilioSessionSnapshot;
  stageWrite: (
    toolName: string,
    args: Record<string, unknown>,
    opts?: {
      readbackAtMs?: number;
      formatReadback?: (toolName: string, normalizedArgs: Record<string, unknown>) => string;
      ttlMs?: number;
    }
  ) => { proposal: StagedProposal; textToken: TwilioTextToken };
  executeWrite: <TResult = unknown>(
    toolName: string,
    args: Record<string, unknown>,
    execute: (normalizedArgs: Record<string, unknown>) => Promise<TResult> | TResult,
    opts?: { proposalId?: string; utterance?: string; utteranceAtMs?: number }
  ) => Promise<{ decision: WriteGateDecision<TResult>; textToken: TwilioTextToken }>;
  getSessionState: () => TwilioSessionSnapshot;
}

/**
 * Wraps a Twilio ConversationRelay WebSocket session with deterministic WriteGate controls.
 * Automatically invalidates pending proposals on caller barge-in (`interrupt`).
 */
export function withTwilioConversationRelay(
  gate: WriteGate,
  options: TwilioConversationRelayOptions = {}
): TwilioConversationRelayController {
  const strategy: SessionKeyStrategy = options.sessionKeyStrategy ?? 'callSid';
  const now = options.now ?? Date.now;

  let sessionId: string | null = null;
  let callSid: string | null = null;
  let from: string | null = null;
  let lastUtterance: string | null = null;
  let lastUtteranceAtMs: number | null = null;
  let lastReadbackCompletedAtMs: number | null = null;
  let interruptedCount = 0;

  const snapshot = (): TwilioSessionSnapshot => ({
    sessionId,
    callSid,
    from,
    lastUtterance,
    lastUtteranceAtMs,
    lastReadbackCompletedAtMs,
    interruptedCount,
  });

  return {
    handleMessage(msg, receivedAtMs) {
      const ts = receivedAtMs ?? now();
      switch (msg.type) {
        case 'setup':
          callSid = msg.callSid.trim() || null;
          from = msg.from?.trim() || null;
          sessionId = resolveVoiceSessionId(msg.callSid, msg.from, strategy);
          lastUtterance = null;
          lastUtteranceAtMs = null;
          lastReadbackCompletedAtMs = null;
          break;
        case 'prompt':
          if (msg.last !== false) {
            lastUtterance = msg.voicePrompt;
            lastUtteranceAtMs = ts;
          }
          break;
        case 'interrupt':
          interruptedCount += 1;
          lastUtterance = null;
          lastUtteranceAtMs = null;
          lastReadbackCompletedAtMs = null;
          if (sessionId) {
            gate.invalidateSession(sessionId);
          }
          break;
        case 'dtmf':
        case 'error':
          break;
      }
      return snapshot();
    },

    markReadbackCompleted(completedAtMs) {
      const ts = completedAtMs ?? now();
      if (typeof ts === 'number' && Number.isFinite(ts) && ts >= 0) {
        lastReadbackCompletedAtMs =
          lastReadbackCompletedAtMs !== null ? Math.max(lastReadbackCompletedAtMs, ts) : ts;
      }
      return snapshot();
    },

    stageWrite(toolName, args, opts = {}) {
      if (!sessionId) {
        throw new Error('Twilio ConversationRelay session has not received a setup event yet.');
      }
      const computedReadbackAtMs =
        opts.readbackAtMs !== undefined
          ? opts.readbackAtMs
          : Math.max(now(), lastUtteranceAtMs ?? 0, lastReadbackCompletedAtMs ?? 0);
      lastReadbackCompletedAtMs = computedReadbackAtMs;
      const proposal = gate.stageProposal({
        sessionId,
        toolName,
        args,
        readbackAtMs: computedReadbackAtMs,
        formatReadback: opts.formatReadback,
        ttlMs: opts.ttlMs,
      });
      return {
        proposal,
        textToken: { type: 'text', token: proposal.readbackText, last: true },
      };
    },

    async executeWrite(toolName, args, execute, opts = {}) {
      if (!sessionId) {
        const decision: WriteGateDecision<never> = {
          allowed: false,
          executed: false,
          duplicate: false,
          code: 'INVALID_INPUT',
          reason: 'Twilio ConversationRelay session has not received a setup event yet.',
          llmInstruction: 'Wait for Twilio setup event before executing writes.',
          requiresFreshReadback: true,
        };
        return {
          decision,
          textToken: { type: 'text', token: 'Your session is still initializing. Please hold a moment.', last: true },
        };
      }

      const utterance = opts.utterance ?? lastUtterance ?? '';
      const utteranceAtMs = opts.utteranceAtMs ?? lastUtteranceAtMs ?? -1;

      // Enforce TTS readback completion watermark unless this is an idempotent replay or parameter drift
      let isCachedReplay = false;
      let argsMatchPending = false;
      try {
        isCachedReplay = Boolean(gate.getReceipt(sessionId, toolName, args));
        const pending = gate.getPendingProposal(sessionId, toolName);
        argsMatchPending = pending !== null && pending.argsHash === computeArgsHash(args);
      } catch {
        isCachedReplay = false;
        argsMatchPending = false;
      }

      if (
        !isCachedReplay &&
        argsMatchPending &&
        lastReadbackCompletedAtMs !== null &&
        Number.isFinite(utteranceAtMs) &&
        utteranceAtMs >= 0 &&
        utteranceAtMs <= lastReadbackCompletedAtMs
      ) {
        const decision: WriteGateDecision<never> = {
          allowed: false,
          executed: false,
          duplicate: false,
          code: 'PREMATURE_CONFIRMATION',
          reason: `Caller utterance timestamp (${utteranceAtMs}) occurred at or before readback completion (${lastReadbackCompletedAtMs}).`,
          llmInstruction:
            'BLOCKED: The caller spoke before the readback finished. Wait for an explicit confirmation after readback completes.',
          requiresFreshReadback: false,
        };
        return {
          decision,
          textToken: {
            type: 'text',
            token: 'I cannot complete that action yet. Please confirm after I finish reading the details back.',
            last: true,
          },
        };
      }

      const decision = await gate.executeWrite({
        sessionId,
        toolName,
        args,
        utterance,
        utteranceAtMs,
        proposalId: opts.proposalId,
        execute,
      });

      let spoken: string;
      if (decision.code === 'EXECUTED') {
        spoken = `Done. Your ${toolName} request is confirmed (receipt ${decision.receipt.receiptId}).`;
      } else if (decision.code === 'DUPLICATE_IDEMPOTENT_REPLAY') {
        spoken = `That ${toolName} request was already completed (receipt ${decision.receipt.receiptId}); no duplicate was created.`;
      } else {
        spoken = 'I cannot complete that action yet. Please confirm the details clearly after I read them back.';
      }

      return {
        decision,
        textToken: { type: 'text', token: spoken, last: true },
      };
    },

    getSessionState: snapshot,
  };
}

// ---------------------------------------------------------------------------
// 2. Vapi Server Tool-Call Adapter
// ---------------------------------------------------------------------------

export interface VapiTranscriptMessage {
  role?: string;
  message?: string;
  time?: number;
  endTime?: number;
  duration?: number;
  secondsFromStart?: number;
}

export interface VapiToolCallItem {
  id: string;
  type?: 'function';
  function: {
    name: string;
    arguments: Record<string, unknown> | string;
  };
}

export interface VapiToolCallPayload {
  message: {
    type?: string;
    timestamp?: number;
    call?: {
      id?: string;
      customer?: { number?: string };
    };
    artifact?: {
      messages?: VapiTranscriptMessage[];
    };
    toolCallList?: VapiToolCallItem[];
    toolWithToolCallList?: Array<{
      name?: string;
      toolCall: {
        id: string;
        parameters?: Record<string, unknown> | string;
        function?: { name?: string; arguments?: Record<string, unknown> | string };
      };
    }>;
  };
}

export interface GatedToolDefinition<TResult = unknown> {
  execute: (normalizedArgs: Record<string, unknown>) => Promise<TResult> | TResult;
  formatReadback?: (toolName: string, normalizedArgs: Record<string, unknown>) => string;
  ttlMs?: number;
}

export interface VapiToolCallOptions {
  sessionKeyStrategy?: SessionKeyStrategy;
  /** Optional prefix (default `"stage_"`) allowing `stage_<toolName>` calls to stage proposals. */
  stageToolPrefix?: string;
  /** If true, calling a write tool with no staged proposal stages it and returns a readback prompt instead of executing. */
  autoStageOnMissing?: boolean;
  /** Trusted server-side utterance override (takes precedence over artifact transcript). */
  utterance?: string;
  utteranceAtMs?: number;
  readbackAtMs?: number;
  now?: () => number;
}

export interface VapiToolCallResponse {
  results: Array<{
    name: string;
    toolCallId: string;
    result: string;
  }>;
}

function parseToolArgs(raw: Record<string, unknown> | string | undefined): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, args: {} };
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, args: parsed as Record<string, unknown> };
      }
      return { ok: false, error: 'Parsed tool arguments must be a JSON object.' };
    } catch (err) {
      return { ok: false, error: `Malformed JSON arguments: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, args: raw };
  }
  return { ok: false, error: 'Tool arguments must be an object.' };
}

function maxFiniteTimestamp(...values: Array<number | null | undefined>): number | null {
  let max: number | null = null;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      max = max === null ? v : Math.max(max, v);
    }
  }
  return max;
}

function vapiMessageEndTimeMs(entry: VapiTranscriptMessage | undefined): number | null {
  if (!entry) return null;
  if (typeof entry.endTime === 'number' && Number.isFinite(entry.endTime) && entry.endTime >= 0) {
    return entry.endTime;
  }
  if (typeof entry.time === 'number' && Number.isFinite(entry.time) && entry.time >= 0) {
    if (typeof entry.duration === 'number' && Number.isFinite(entry.duration) && entry.duration > 0) {
      return entry.time + entry.duration;
    }
    return entry.time;
  }
  return null;
}

interface VapiTranscriptContext {
  utterance: string;
  utteranceAtMs: number;
  userIndex: number;
  assistantIndex: number;
  assistantEndTimeMs: number | null;
  maxMessageTimeMs: number | null;
}

/**
 * Audit fixes #12 & #15:
 * - Never falls back to webhook timestamp when a Vapi user message lacks `time` (fails closed with `-1`).
 * - Extracts the platform assistant-message end time (`endTime` / `time + duration` / `time`) so
 *   readback boundaries share Vapi's platform clock and catch confirmations spoken during TTS.
 */
function extractVapiTranscriptContext(messages: VapiTranscriptMessage[] | undefined): VapiTranscriptContext {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      utterance: '',
      utteranceAtMs: -1,
      userIndex: -1,
      assistantIndex: -1,
      assistantEndTimeMs: null,
      maxMessageTimeMs: null,
    };
  }

  let utterance = '';
  let utteranceAtMs = -1;
  let userIndex = -1;
  let assistantIndex = -1;
  let assistantEndTimeMs: number | null = null;
  let maxMessageTimeMs: number | null = null;

  for (let i = 0; i < messages.length; i += 1) {
    const entry = messages[i];
    const endMs = vapiMessageEndTimeMs(entry);
    maxMessageTimeMs = maxFiniteTimestamp(maxMessageTimeMs, endMs, entry?.time);

    if (entry?.role === 'user' && typeof entry.message === 'string' && entry.message.trim()) {
      userIndex = i;
      utterance = entry.message;
      utteranceAtMs =
        typeof entry.time === 'number' && Number.isFinite(entry.time) && entry.time >= 0
          ? entry.time
          : -1;
    } else if (entry?.role === 'assistant' || entry?.role === 'bot') {
      assistantIndex = i;
      assistantEndTimeMs = endMs;
    }
  }

  return {
    utterance,
    utteranceAtMs,
    userIndex,
    assistantIndex,
    assistantEndTimeMs,
    maxMessageTimeMs,
  };
}

function extractVapiToolCalls(payload: VapiToolCallPayload): Array<{ id: string; name: string; rawArgs: Record<string, unknown> | string | undefined }> {
  const msg = payload?.message;
  if (!msg) return [];
  if (Array.isArray(msg.toolCallList) && msg.toolCallList.length > 0) {
    return msg.toolCallList.map((item) => ({
      id: item.id,
      name: item.function.name,
      rawArgs: item.function.arguments,
    }));
  }
  if (Array.isArray(msg.toolWithToolCallList) && msg.toolWithToolCallList.length > 0) {
    return msg.toolWithToolCallList.map((entry) => ({
      id: entry.toolCall.id,
      name: entry.toolCall.function?.name ?? entry.name ?? '',
      rawArgs: entry.toolCall.function?.arguments ?? entry.toolCall.parameters,
    }));
  }
  return [];
}

/**
 * Deterministic Vapi `tool-calls` webhook handler enforcing all 6 WriteGate rules.
 * Reads caller consent strictly from server-side `artifact.messages` (role === 'user') or
 * trusted `options`, never from LLM-supplied tool arguments.
 */
export async function handleVapiToolCall(
  gate: WriteGate,
  payload: VapiToolCallPayload,
  registry: Record<string, GatedToolDefinition>,
  options: VapiToolCallOptions = {}
): Promise<VapiToolCallResponse> {
  const strategy: SessionKeyStrategy = options.sessionKeyStrategy ?? 'callSid';
  const stagePrefix = options.stageToolPrefix ?? 'stage_';
  const now = options.now ?? Date.now;

  const sessionId = resolveVoiceSessionId(
    payload?.message?.call?.id,
    payload?.message?.call?.customer?.number,
    strategy
  );

  const calls = extractVapiToolCalls(payload);
  const vapiCtx = extractVapiTranscriptContext(payload?.message?.artifact?.messages);
  const utterance = options.utterance ?? vapiCtx.utterance;
  const utteranceAtMs = options.utteranceAtMs ?? vapiCtx.utteranceAtMs;
  const platformStageReadbackAtMs =
    options.readbackAtMs ??
    maxFiniteTimestamp(vapiCtx.assistantEndTimeMs, vapiCtx.maxMessageTimeMs, payload?.message?.timestamp) ??
    now();

  const results: VapiToolCallResponse['results'] = [];

  for (const call of calls) {
    if (!sessionId) {
      results.push({
        name: call.name,
        toolCallId: call.id,
        result: JSON.stringify({
          ok: false,
          code: 'INVALID_INPUT',
          reason: 'Missing Vapi call.id or caller phone for WriteGate session binding.',
        }),
      });
      continue;
    }

    const parsed = parseToolArgs(call.rawArgs);
    if (!parsed.ok) {
      results.push({
        name: call.name,
        toolCallId: call.id,
        result: JSON.stringify({
          ok: false,
          code: 'INVALID_INPUT',
          reason: parsed.error,
        }),
      });
      continue;
    }

    // Explicit stage_<toolName> call
    if (stagePrefix && call.name.startsWith(stagePrefix)) {
      const targetTool = call.name.slice(stagePrefix.length);
      const def = registry[targetTool];
      if (!def) {
        results.push({
          name: call.name,
          toolCallId: call.id,
          result: JSON.stringify({
            ok: false,
            code: 'UNKNOWN_TOOL',
            reason: `No registered write tool named "${targetTool}".`,
          }),
        });
        continue;
      }
      try {
        const proposal = gate.stageProposal({
          sessionId,
          toolName: targetTool,
          args: parsed.args,
          readbackAtMs: platformStageReadbackAtMs,
          formatReadback: def.formatReadback,
          ttlMs: def.ttlMs,
        });
        results.push({
          name: call.name,
          toolCallId: call.id,
          result: JSON.stringify({
            ok: true,
            status: 'STAGED',
            proposalId: proposal.proposalId,
            argsHash: proposal.argsHash,
            readbackText: proposal.readbackText,
            readbackAtMs: proposal.readbackAtMs,
            instruction: `Read back verbatim and wait for explicit confirmation: ${proposal.readbackText}`,
          }),
        });
      } catch (err) {
        results.push({
          name: call.name,
          toolCallId: call.id,
          result: JSON.stringify({
            ok: false,
            code: 'INVALID_INPUT',
            reason: err instanceof Error ? err.message : String(err),
          }),
        });
      }
      continue;
    }

    const def = registry[call.name];
    if (!def) {
      results.push({
        name: call.name,
        toolCallId: call.id,
        result: JSON.stringify({
          ok: false,
          code: 'UNKNOWN_TOOL',
          reason: `No registered write tool named "${call.name}".`,
        }),
      });
      continue;
    }

    let alreadyCommitted = false;
    if (options.autoStageOnMissing) {
      try {
        alreadyCommitted = Boolean(gate.getReceipt(sessionId, call.name, parsed.args));
      } catch (err) {
        results.push({
          name: call.name,
          toolCallId: call.id,
          result: JSON.stringify({
            ok: false,
            code: 'INVALID_INPUT',
            reason: err instanceof Error ? err.message : String(err),
          }),
        });
        continue;
      }
    }

    if (options.autoStageOnMissing && !gate.getPendingProposal(sessionId, call.name) && !alreadyCommitted) {
      try {
        const proposal = gate.stageProposal({
          sessionId,
          toolName: call.name,
          args: parsed.args,
          readbackAtMs: platformStageReadbackAtMs,
          formatReadback: def.formatReadback,
          ttlMs: def.ttlMs,
        });
        results.push({
          name: call.name,
          toolCallId: call.id,
          result: JSON.stringify({
            ok: false,
            executed: false,
            code: 'CONFIRMATION_REQUIRED',
            proposalId: proposal.proposalId,
            readbackText: proposal.readbackText,
            readbackAtMs: proposal.readbackAtMs,
            instruction: `NOT EXECUTED YET. Read back to caller and wait for explicit yes/confirm: ${proposal.readbackText}`,
          }),
        });
      } catch (err) {
        results.push({
          name: call.name,
          toolCallId: call.id,
          result: JSON.stringify({
            ok: false,
            code: 'INVALID_INPUT',
            reason: err instanceof Error ? err.message : String(err),
          }),
        });
      }
      continue;
    }

    // Audit fix #15: align against platform assistant-message endTime before executing
    // (skip if cached replay OR if args drifted so Rule 5 invalidates the drifted proposal)
    let hasCachedReceipt = false;
    let argsMatchPending = false;
    try {
      hasCachedReceipt = Boolean(gate.getReceipt(sessionId, call.name, parsed.args));
      const pending = gate.getPendingProposal(sessionId, call.name);
      argsMatchPending = pending !== null && pending.argsHash === computeArgsHash(parsed.args);
    } catch {
      hasCachedReceipt = false;
      argsMatchPending = false;
    }

    if (!hasCachedReceipt && argsMatchPending) {
      const assistantSpokeLast =
        options.utterance === undefined &&
        vapiCtx.assistantIndex >= 0 &&
        vapiCtx.assistantIndex > vapiCtx.userIndex;
      const spokeDuringAssistantReadback =
        vapiCtx.assistantEndTimeMs !== null &&
        Number.isFinite(utteranceAtMs) &&
        utteranceAtMs >= 0 &&
        utteranceAtMs <= vapiCtx.assistantEndTimeMs;

      if (assistantSpokeLast || spokeDuringAssistantReadback) {
        results.push({
          name: call.name,
          toolCallId: call.id,
          result: JSON.stringify({
            allowed: false,
            executed: false,
            duplicate: false,
            code: 'PREMATURE_CONFIRMATION',
            reason: assistantSpokeLast
              ? 'Latest platform transcript turn is the assistant readback; wait for a subsequent caller confirmation.'
              : `Caller utterance timestamp (${utteranceAtMs}) must be strictly after assistant readback endTime (${vapiCtx.assistantEndTimeMs}).`,
            llmInstruction:
              'BLOCKED: The caller has not confirmed after the readback finished speaking. Wait for a clear post-readback confirmation.',
            requiresFreshReadback: false,
          }),
        });
        continue;
      }
    }

    const decision = await gate.executeWrite({
      sessionId,
      toolName: call.name,
      args: parsed.args,
      utterance,
      utteranceAtMs,
      execute: def.execute,
    });

    results.push({
      name: call.name,
      toolCallId: call.id,
      result: JSON.stringify(decision),
    });
  }

  return { results };
}

// ---------------------------------------------------------------------------
// 3. Retell AI Custom Function Adapter
// ---------------------------------------------------------------------------

export interface RetellTranscriptUtterance {
  role: 'agent' | 'user' | string;
  content: string;
  timestamp_ms?: number;
  end_timestamp_ms?: number;
  words?: Array<{ word: string; start?: number; end?: number }>;
}

export interface RetellCustomFunctionPayload {
  call?: {
    call_id?: string;
    from_number?: string;
    start_timestamp?: number;
    transcript_object?: RetellTranscriptUtterance[];
  };
  name: string;
  args: Record<string, unknown>;
}

export interface RetellCustomFunctionOptions {
  sessionKeyStrategy?: SessionKeyStrategy;
  action?: 'stage' | 'execute';
  autoStageOnMissing?: boolean;
  utterance?: string;
  utteranceAtMs?: number;
  readbackAtMs?: number;
  proposalId?: string;
  now?: () => number;
}

export interface RetellCustomFunctionResponse<TResult = unknown> {
  ok: boolean;
  executed: boolean;
  duplicate: boolean;
  code: string;
  readbackText?: string;
  proposalId?: string;
  receipt?: WriteAuditReceipt<TResult>;
  reason?: string;
  instruction?: string;
}

interface RetellTranscriptContext {
  utterance: string;
  utteranceAtMs: number;
  userIndex: number;
  agentIndex: number;
  agentEndTimeMs: number | null;
  maxTranscriptEndMs: number | null;
}

function retellEntryTimesMs(
  startTimestamp: number | undefined,
  entry: RetellTranscriptUtterance | undefined
): { startMs: number | null; endMs: number | null } {
  if (!entry) return { startMs: null, endMs: null };
  let startMs: number | null = null;
  let endMs: number | null = null;

  if (typeof entry.timestamp_ms === 'number' && Number.isFinite(entry.timestamp_ms) && entry.timestamp_ms >= 0) {
    startMs = entry.timestamp_ms;
  }
  if (typeof entry.end_timestamp_ms === 'number' && Number.isFinite(entry.end_timestamp_ms) && entry.end_timestamp_ms >= 0) {
    endMs = entry.end_timestamp_ms;
  }

  if (
    typeof startTimestamp === 'number' &&
    Number.isFinite(startTimestamp) &&
    Array.isArray(entry.words) &&
    entry.words.length > 0
  ) {
    const firstWord = entry.words[0];
    const lastWord = entry.words[entry.words.length - 1];
    if (startMs === null && typeof firstWord?.start === 'number' && Number.isFinite(firstWord.start) && firstWord.start >= 0) {
      startMs = Math.round(startTimestamp + firstWord.start * 1000);
    }
    if (endMs === null && typeof lastWord?.end === 'number' && Number.isFinite(lastWord.end) && lastWord.end >= 0) {
      endMs = Math.round(startTimestamp + lastWord.end * 1000);
    }
  }

  return {
    startMs: startMs ?? endMs,
    endMs: endMs ?? startMs,
  };
}

/**
 * Audit fix #15: extracts Retell user utterance start/timestamp AND latest agent readback end time
 * on Retell's platform clock so confirmations spoken during TTS readback are blocked.
 */
function extractRetellTranscriptContext(
  call: RetellCustomFunctionPayload['call']
): RetellTranscriptContext {
  const transcript = call?.transcript_object;
  if (!Array.isArray(transcript) || transcript.length === 0) {
    return {
      utterance: '',
      utteranceAtMs: -1,
      userIndex: -1,
      agentIndex: -1,
      agentEndTimeMs: null,
      maxTranscriptEndMs: null,
    };
  }

  let utterance = '';
  let utteranceAtMs = -1;
  let userIndex = -1;
  let agentIndex = -1;
  let agentEndTimeMs: number | null = null;
  let maxTranscriptEndMs: number | null = null;

  for (let i = 0; i < transcript.length; i += 1) {
    const entry = transcript[i];
    const times = retellEntryTimesMs(call?.start_timestamp, entry);
    maxTranscriptEndMs = maxFiniteTimestamp(maxTranscriptEndMs, times.endMs, times.startMs);

    if (entry?.role === 'user' && typeof entry.content === 'string' && entry.content.trim()) {
      userIndex = i;
      utterance = entry.content;
      // Prefer word start time when available so a "yes" started mid-readback is caught
      utteranceAtMs = times.startMs ?? times.endMs ?? -1;
    } else if (entry?.role === 'agent' || entry?.role === 'assistant') {
      agentIndex = i;
      agentEndTimeMs = times.endMs;
    }
  }

  return {
    utterance,
    utteranceAtMs,
    userIndex,
    agentIndex,
    agentEndTimeMs,
    maxTranscriptEndMs,
  };
}

/**
 * Deterministic Retell AI Custom Function handler enforcing all 6 WriteGate rules.
 */
export async function handleRetellCustomFunction<TResult = unknown>(
  gate: WriteGate,
  payload: RetellCustomFunctionPayload,
  registry: Record<string, GatedToolDefinition<TResult>>,
  options: RetellCustomFunctionOptions = {}
): Promise<RetellCustomFunctionResponse<TResult>> {
  const strategy: SessionKeyStrategy = options.sessionKeyStrategy ?? 'callSid';
  const now = options.now ?? Date.now;
  const sessionId = resolveVoiceSessionId(payload?.call?.call_id, payload?.call?.from_number, strategy);

  if (!sessionId) {
    return {
      ok: false,
      executed: false,
      duplicate: false,
      code: 'INVALID_INPUT',
      reason: 'Missing Retell call.call_id or call.from_number for WriteGate session binding.',
    };
  }

  const def = registry[payload.name];
  if (!def) {
    return {
      ok: false,
      executed: false,
      duplicate: false,
      code: 'UNKNOWN_TOOL',
      reason: `No registered Retell custom function named "${payload.name}".`,
    };
  }

  const args = payload.args ?? {};
  let alreadyCommitted = false;
  if (options.autoStageOnMissing === true && options.action !== 'stage') {
    try {
      alreadyCommitted = Boolean(gate.getReceipt(sessionId, payload.name, args));
    } catch (err) {
      return {
        ok: false,
        executed: false,
        duplicate: false,
        code: 'INVALID_INPUT',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
  const shouldStage =
    options.action === 'stage' ||
    (options.autoStageOnMissing === true &&
      !gate.getPendingProposal(sessionId, payload.name) &&
      !alreadyCommitted);

  const retellCtx = extractRetellTranscriptContext(payload.call);
  const platformStageReadbackAtMs =
    options.readbackAtMs ??
    maxFiniteTimestamp(retellCtx.agentEndTimeMs, retellCtx.maxTranscriptEndMs, payload.call?.start_timestamp) ??
    now();

  if (shouldStage) {
    try {
      const proposal = gate.stageProposal({
        sessionId,
        toolName: payload.name,
        args,
        readbackAtMs: platformStageReadbackAtMs,
        formatReadback: def.formatReadback,
        ttlMs: def.ttlMs,
      });
      return {
        ok: options.action === 'stage',
        executed: false,
        duplicate: false,
        code: options.action === 'stage' ? 'STAGED' : 'CONFIRMATION_REQUIRED',
        proposalId: proposal.proposalId,
        readbackText: proposal.readbackText,
        instruction: `Read back verbatim to the caller and wait for explicit confirmation: ${proposal.readbackText}`,
      };
    } catch (err) {
      return {
        ok: false,
        executed: false,
        duplicate: false,
        code: 'INVALID_INPUT',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const utterance = options.utterance ?? retellCtx.utterance;
  const utteranceAtMs = options.utteranceAtMs ?? retellCtx.utteranceAtMs;

  // Audit fix #15: verify against platform agent readback end timestamp unless already committed or drifted
  let hasCachedReceipt = false;
  let argsMatchPending = false;
  try {
    hasCachedReceipt = Boolean(gate.getReceipt(sessionId, payload.name, args));
    const pending = gate.getPendingProposal(sessionId, payload.name);
    argsMatchPending = pending !== null && pending.argsHash === computeArgsHash(args);
  } catch {
    hasCachedReceipt = false;
    argsMatchPending = false;
  }

  if (!hasCachedReceipt && argsMatchPending) {
    const agentSpokeLast =
      options.utterance === undefined &&
      retellCtx.agentIndex >= 0 &&
      retellCtx.agentIndex > retellCtx.userIndex;
    const spokeDuringAgentReadback =
      retellCtx.agentEndTimeMs !== null &&
      Number.isFinite(utteranceAtMs) &&
      utteranceAtMs >= 0 &&
      utteranceAtMs <= retellCtx.agentEndTimeMs;

    if (agentSpokeLast || spokeDuringAgentReadback) {
      return {
        ok: false,
        executed: false,
        duplicate: false,
        code: 'PREMATURE_CONFIRMATION',
        reason: agentSpokeLast
          ? 'Latest platform transcript turn is the agent readback; wait for caller confirmation.'
          : `Caller utterance timestamp (${utteranceAtMs}) must be strictly after agent readback end (${retellCtx.agentEndTimeMs}).`,
        instruction:
          'BLOCKED: Wait for the caller to confirm explicitly after the readback finishes speaking.',
      };
    }
  }

  const decision = await gate.executeWrite<TResult>({
    sessionId,
    toolName: payload.name,
    args,
    utterance,
    utteranceAtMs,
    proposalId: options.proposalId,
    execute: def.execute,
  });

  if (decision.code === 'EXECUTED') {
    return {
      ok: true,
      executed: true,
      duplicate: false,
      code: decision.code,
      receipt: decision.receipt,
    };
  }
  if (decision.code === 'DUPLICATE_IDEMPOTENT_REPLAY') {
    return {
      ok: false,
      executed: false,
      duplicate: true,
      code: decision.code,
      reason: decision.reason,
      receipt: decision.receipt,
    };
  }
  return {
    ok: false,
    executed: false,
    duplicate: false,
    code: decision.code,
    reason: decision.reason,
    instruction: decision.llmInstruction,
  };
}

// ---------------------------------------------------------------------------
// 4. MCP Tool Handler Wrapper (`tools/call`)
// ---------------------------------------------------------------------------

export interface McpToolCallMeta {
  sessionId: string;
  action?: 'stage' | 'execute';
  proposalId?: string;
  /** Caller confirmation utterance supplied by the trusted MCP host/transport, never LLM args. */
  utterance?: string;
  utteranceAtMs?: number;
  readbackAtMs?: number;
}

export interface McpToolCallRequest<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  arguments: TArgs;
  meta?: McpToolCallMeta;
}

export interface McpToolCallResult {
  isError: boolean;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
}

export interface WrapMcpToolOptions {
  formatReadback?: (toolName: string, normalizedArgs: Record<string, unknown>) => string;
  ttlMs?: number;
  /** Optional host-side resolver for trusted confirmation context when not passed in `request.meta`. */
  resolveContext?: (sessionId: string) => { utterance: string; utteranceAtMs: number } | null;
  now?: () => number;
}

/**
 * Wraps an MCP `tools/call` handler with WriteGate's 6-rule deterministic state machine.
 */
export function wrapMcpToolHandler<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
>(
  gate: WriteGate,
  toolName: string,
  handler: (normalizedArgs: TArgs) => Promise<TResult> | TResult,
  options: WrapMcpToolOptions = {}
): (request: McpToolCallRequest<TArgs>) => Promise<McpToolCallResult> {
  const now = options.now ?? Date.now;

  return async (request: McpToolCallRequest<TArgs>): Promise<McpToolCallResult> => {
    if (request.name !== toolName) {
      const payload = {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'TOOL_NAME_MISMATCH',
        reason: `Wrapped MCP handler expects tool "${toolName}", received "${request.name}".`,
      };
      return {
        isError: true,
        content: [{ type: 'text', text: payload.reason }],
        structuredContent: payload,
      };
    }

    const sessionId = request.meta?.sessionId?.trim();
    if (!sessionId) {
      const payload = {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'MISSING_SESSION_ID',
        reason: 'MCP WriteGate requires a trusted meta.sessionId.',
      };
      return {
        isError: true,
        content: [{ type: 'text', text: payload.reason }],
        structuredContent: payload,
      };
    }

    const action = request.meta?.action ?? 'execute';
    if (action === 'stage') {
      try {
        const proposal = gate.stageProposal({
          sessionId,
          toolName,
          args: request.arguments,
          readbackAtMs: request.meta?.readbackAtMs ?? now(),
          formatReadback: options.formatReadback,
          ttlMs: options.ttlMs,
        });
        return {
          isError: false,
          content: [{ type: 'text', text: proposal.readbackText }],
          structuredContent: {
            status: 'STAGED',
            executed: false,
            proposal,
          },
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: reason }],
          structuredContent: { allowed: false, executed: false, duplicate: false, code: 'INVALID_INPUT', reason },
        };
      }
    }

    const resolved = options.resolveContext?.(sessionId);
    const utterance = request.meta?.utterance ?? resolved?.utterance ?? '';
    const utteranceAtMs = request.meta?.utteranceAtMs ?? resolved?.utteranceAtMs ?? -1;

    const decision = await gate.executeWrite<TResult>({
      sessionId,
      toolName,
      args: request.arguments,
      utterance,
      utteranceAtMs,
      proposalId: request.meta?.proposalId,
      execute: (normalizedArgs) => handler(normalizedArgs as TArgs),
    });

    if (decision.code === 'EXECUTED') {
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(decision.receipt) }],
        structuredContent: decision as unknown as Record<string, unknown>,
      };
    }

    if (decision.code === 'DUPLICATE_IDEMPOTENT_REPLAY') {
      return {
        isError: false,
        content: [{ type: 'text', text: `${decision.reason} Receipt: ${JSON.stringify(decision.receipt)}` }],
        structuredContent: decision as unknown as Record<string, unknown>,
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `${decision.code}: ${decision.reason} ${decision.llmInstruction}` }],
      structuredContent: decision as unknown as Record<string, unknown>,
    };
  };
}
