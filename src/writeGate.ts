import { createHash, timingSafeEqual } from 'node:crypto';

export const DEFAULT_PROPOSAL_TTL_MS = 5 * 60_000;
export const DEFAULT_LEDGER_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_PROPOSALS = 5_000;
export const DEFAULT_MAX_LEDGER_ENTRIES = 10_000;
const MAX_CONFIRMATION_UTTERANCE_CHARS = 140;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type ConfirmationRejectionCode =
  | 'EMPTY_UTTERANCE'
  | 'UTTERANCE_TOO_LONG'
  | 'QUESTION_UTTERANCE'
  | 'NEGATED_UTTERANCE'
  | 'HEDGED_OR_AMBIGUOUS'
  | 'CORRECTION_OR_VALUE_CHANGE'
  | 'UNEXPECTED_CONTENT_OR_INSTRUCTION'
  | 'NOT_EXPLICIT_CONFIRMATION';

export type ConfirmationClassification =
  | {
      accepted: true;
      normalizedUtterance: string;
      matchedAnchors: string[];
    }
  | {
      accepted: false;
      normalizedUtterance: string;
      code: ConfirmationRejectionCode;
      reason: string;
    };

export type WriteGateBlockCode =
  | 'INVALID_INPUT'
  | 'NO_STAGED_PROPOSAL'
  | 'PROPOSAL_ID_MISMATCH'
  | 'PROPOSAL_EXPIRED'
  | 'PROPOSAL_IN_FLIGHT'
  | 'PARAMETER_DRIFT'
  | 'INVALID_TIMESTAMP'
  | 'PREMATURE_CONFIRMATION'
  | 'CONFIRMATION_ALREADY_CONSUMED'
  | ConfirmationRejectionCode
  | 'EXECUTION_FAILED';

export interface WriteGateOptions {
  /** Clock source returning ms since Unix epoch. Defaults to `Date.now`. */
  now?: () => number;
  /** Default lifetime of a staged proposal before requiring a fresh readback. */
  proposalTtlMs?: number;
  /** Lifetime of committed receipts in the SHA-256 idempotency ledger. */
  ledgerTtlMs?: number;
  /** Upper bound on concurrent pending proposals kept in memory. */
  maxProposals?: number;
  /** Upper bound on cached idempotency receipts kept in memory. */
  maxLedgerEntries?: number;
}

export interface StageProposalInput {
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Timestamp (ms) when the readback was presented to the caller. Defaults to gate clock. */
  readbackAtMs?: number;
  /** Optional deterministic human-readable readback formatter. */
  formatReadback?: (toolName: string, normalizedArgs: Record<string, unknown>) => string;
  /** Optional per-proposal TTL override (ms). */
  ttlMs?: number;
}

export interface StagedProposal {
  proposalId: string;
  sessionId: string;
  toolName: string;
  normalizedArgs: Record<string, unknown>;
  argsHash: string;
  readbackText: string;
  readbackAtMs: number;
  stagedAtWallClockMs: number;
  ttlMs: number;
  expiresAtMs: number;
  revision: number;
}

export interface ExecuteWriteInput<TResult = unknown> {
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Caller utterance captured from a trusted transcript channel (never LLM-invented booleans). */
  utterance: string;
  /** Timestamp (ms) when the caller spoke the confirmation utterance. */
  utteranceAtMs: number;
  /** Optional explicit proposalId binding. */
  proposalId?: string;
  /** Side-effecting write executor invoked at most once per idempotency key. */
  execute: (normalizedArgs: Record<string, unknown>) => Promise<TResult> | TResult;
}

export interface WriteAuditReceipt<TResult = unknown> {
  receiptId: string;
  idempotencyKey: string;
  sessionId: string;
  toolName: string;
  proposalId: string;
  argsHash: string;
  normalizedArgs: Record<string, unknown>;
  readbackText: string;
  readbackAtMs: number;
  utterance: string;
  utteranceAtMs: number;
  committedAtMs: number;
  receiptHash: string;
  result: TResult;
}

export type WriteGateDecision<TResult = unknown> =
  | {
      allowed: true;
      executed: true;
      duplicate: false;
      code: 'EXECUTED';
      receipt: WriteAuditReceipt<TResult>;
    }
  | {
      allowed: false;
      executed: false;
      duplicate: true;
      code: 'DUPLICATE_IDEMPOTENT_REPLAY';
      reason: string;
      receipt: WriteAuditReceipt<TResult>;
    }
  | {
      allowed: false;
      executed: false;
      duplicate: false;
      code: WriteGateBlockCode;
      reason: string;
      llmInstruction: string;
      requiresFreshReadback: boolean;
      invalidatedProposalId?: string;
    };

interface LedgerRecord {
  receipt: WriteAuditReceipt<unknown>;
  expiresAtWallClockMs: number;
}

// ---------------------------------------------------------------------------
// Deterministic normalization & canonical SHA-256 hashing
// ---------------------------------------------------------------------------

function normalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string') {
    return (value as string).normalize('NFC').trim();
  }
  if (kind === 'number') {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new TypeError(`WriteGate arguments cannot contain non-finite number: ${String(num)}`);
    }
    return Object.is(num, -0) ? 0 : num;
  }
  if (kind === 'boolean') return value;
  if (kind === 'bigint') return (value as bigint).toString();
  if (kind === 'undefined') return undefined;
  if (kind === 'function' || kind === 'symbol') {
    throw new TypeError(`WriteGate arguments cannot contain unsupported type: ${kind}`);
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new TypeError('WriteGate arguments cannot contain an invalid Date.');
    }
    return value.toISOString();
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new TypeError('WriteGate arguments cannot contain circular references.');
  }
  seen.add(obj);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const normalized = normalizeValue(item, seen);
        return normalized === undefined ? null : normalized;
      });
    }

    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new TypeError(`WriteGate arguments cannot contain forbidden key "${key}".`);
      }
      const normalized = normalizeValue(record[key], seen);
      if (normalized !== undefined) {
        out[key] = normalized;
      }
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Produces a deep-cloned, key-sorted, Unicode-NFC normalized copy of tool arguments.
 * Mutating the input object after calling `stageProposal` has zero effect on stored state.
 */
export function normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainRecord(args)) {
    throw new TypeError('WriteGate args must be a plain key-value object.');
  }
  return normalizeValue(args, new WeakSet<object>()) as Record<string, unknown>;
}

function serializeCanonical(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonical(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined) {
      pairs.push(`${JSON.stringify(k)}:${serializeCanonical(v)}`);
    }
  }
  return `{${pairs.join(',')}}`;
}

/** Canonical JSON representation with lexicographically sorted object keys. */
export function canonicalizeJson(value: unknown): string {
  const normalized = normalizeValue(value, new WeakSet<object>());
  return serializeCanonical(normalized === undefined ? null : normalized);
}

/** SHA-256 hex digest of canonical normalized tool arguments. */
export function computeArgsHash(args: Record<string, unknown>): string {
  const normalized = normalizeArgs(args);
  return sha256Hex(serializeCanonical(normalized));
}

/** Collision-free SHA-256 idempotency key over `(sessionId, toolName, argsHash)`. */
export function computeIdempotencyKey(sessionId: string, toolName: string, argsHash: string): string {
  const payload = JSON.stringify([sessionId.normalize('NFC').trim(), toolName.normalize('NFC').trim(), argsHash]);
  return sha256Hex(payload);
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function cloneJsonSafe<T>(value: T): T {
  return structuredClone(value);
}

/** Default deterministic readback string sorted by argument key. */
export function formatDefaultReadback(toolName: string, normalizedArgs: Record<string, unknown>): string {
  const keys = Object.keys(normalizedArgs).sort();
  if (keys.length === 0) {
    return `Please confirm executing ${toolName} with no parameters.`;
  }
  const summary = keys
    .map((key) => {
      const val = normalizedArgs[key];
      const rendered = typeof val === 'string' ? val : serializeCanonical(val);
      return `${key}=${rendered}`;
    })
    .join('; ');
  return `Please confirm ${toolName}: ${summary}. Say yes or confirm to proceed.`;
}

function computeReceiptHash(receipt: Omit<WriteAuditReceipt<unknown>, 'receiptHash'>): string {
  return sha256Hex(
    canonicalizeJson({
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      sessionId: receipt.sessionId,
      toolName: receipt.toolName,
      proposalId: receipt.proposalId,
      argsHash: receipt.argsHash,
      normalizedArgs: receipt.normalizedArgs,
      readbackText: receipt.readbackText,
      readbackAtMs: receipt.readbackAtMs,
      utterance: receipt.utterance,
      utteranceAtMs: receipt.utteranceAtMs,
      committedAtMs: receipt.committedAtMs,
      result: receipt.result === undefined ? null : receipt.result,
    })
  );
}

/** Verifies that a `WriteAuditReceipt` has not been tampered with. */
export function verifyReceiptHash(receipt: WriteAuditReceipt<unknown>): boolean {
  try {
    const { receiptHash, ...rest } = receipt;
    if (typeof receiptHash !== 'string' || receiptHash.length !== 64) return false;
    return safeEqualHex(receiptHash, computeReceiptHash(rest));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Rule 4: Deterministic English + Vietnamese Confirmation Classifier
// ---------------------------------------------------------------------------

/** Builds a Unicode-aware word-bounded regex (unlike JS `\b`, works for Vietnamese diacritics). */
function unicodePhraseRegex(phrases: readonly string[]): RegExp {
  const escaped = phrases
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .sort((a, b) => b.length - a.length);
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}_])`, 'iu');
}

const QUESTION_START_RE = unicodePhraseRegex([
  'what',
  'why',
  'how',
  'when',
  'where',
  'who',
  'which',
  'is',
  'are',
  'am',
  'was',
  'were',
  'can',
  'could',
  'would',
  'will',
  'shall',
  'should',
  'do',
  'does',
  'did',
  'have',
  'has',
  'had',
  'có phải',
  'phải không',
  'đúng không',
  'bao nhiêu',
  'khi nào',
  'ở đâu',
  'thế nào',
  'tại sao',
]);

const VIETNAMESE_QUESTION_TAIL_RE = unicodePhraseRegex([
  'phải không',
  'đúng không',
  'được không',
  'chưa',
  'à',
  'hả',
  'sao',
  'gì',
  'nào',
]);

const INVERTED_QUESTION_CLAUSE_RE =
  /(?<![\p{L}\p{N}_])(?:is\s+(?:it|that|this|there)|are\s+(?:you|we|they|those)|can\s+(?:you|we|i)|could\s+(?:you|we|i)|would\s+(?:you|we|i)|will\s+(?:you|it|that)|do\s+(?:you|we|i)|does\s+(?:it|that)|did\s+(?:you|it|that)|should\s+(?:i|we|you))(?![\p{L}\p{N}_])/iu;

const NEGATION_RE = unicodePhraseRegex([
  // English negations & cancellations
  'no',
  'nope',
  'nah',
  'not',
  'never',
  "don't",
  'dont',
  "doesn't",
  'doesnt',
  "didn't",
  'didnt',
  "won't",
  'wont',
  "wouldn't",
  'wouldnt',
  "can't",
  'cant',
  'cannot',
  "couldn't",
  'couldnt',
  "shouldn't",
  'shouldnt',
  "isn't",
  'isnt',
  "aren't",
  'arent',
  "wasn't",
  'wasnt',
  "weren't",
  'werent',
  "ain't",
  'aint',
  'incorrect',
  'unconfirmed',
  'disconfirm',
  'wrong',
  'false',
  'cancel',
  'abort',
  'stop',
  'deny',
  'denied',
  'reject',
  'rejected',
  'decline',
  'refuse',
  'undo',
  'disagree',
  'nevermind',
  'never mind',
  'do not',
  'negative',
  // Vietnamese negations & cancellations (accented + common unaccented)
  'không',
  'khong',
  'ko',
  'chưa',
  'chua',
  'đừng',
  'hủy',
  'huỷ',
  'huy',
  'dừng',
  'thôi',
  'sai',
  'nhầm',
  'nham',
  'từ chối',
  'tu choi',
  'bỏ',
  'bỏ qua',
  'không phải',
  'khong phai',
]);

const HEDGE_OR_DELAY_RE = unicodePhraseRegex([
  // English hedges, stalls, and conditionals
  'maybe',
  'perhaps',
  'possibly',
  'probably',
  'likely',
  'unlikely',
  'might',
  'may',
  'i guess',
  'guess',
  'i think',
  'think so',
  'i suppose',
  'suppose',
  'i believe',
  'i assume',
  'seems like',
  'kind of',
  'kinda',
  'sort of',
  'sorta',
  'mostly',
  'roughly',
  'almost',
  'basically',
  'unsure',
  'uncertain',
  'idk',
  'hold on',
  'hold up',
  'hang on',
  'wait',
  'one sec',
  'one second',
  'one moment',
  'just a sec',
  'just a second',
  'just a moment',
  'give me a second',
  'give me a moment',
  'pause',
  'slow down',
  'let me check',
  'let me see',
  'let me think',
  'let me verify',
  'let me look',
  'let me confirm',
  'need to check',
  'have to check',
  'check first',
  'verify first',
  'double check',
  'later',
  'sometime',
  'depends',
  'if',
  'unless',
  'assuming',
  'provided',
  'but',
  'however',
  'except',
  'though',
  'although',
  'yet',
  'still',
  // Vietnamese hedges, stalls, and conditionals
  'có lẽ',
  'co le',
  'có thể',
  'co the',
  'chắc là',
  'chắc vậy',
  'chắc thế',
  'hình như',
  'tôi đoán',
  'khoan',
  'khoan đã',
  'đợi',
  'chờ',
  'từ từ',
  'để tôi kiểm tra',
  'để kiểm tra',
  'để tôi xem',
  'để xem',
  'để em xem',
  'để anh xem',
  'để chị xem',
  'chưa chắc',
  'tạm thời',
  'tạm',
  'nhưng',
  'tuy nhiên',
  'nếu',
  'trừ khi',
]);

const CORRECTION_OR_VALUE_RE = unicodePhraseRegex([
  // English corrections
  'actually',
  'instead',
  'change',
  'changed',
  'modify',
  'edit',
  'update',
  'fix',
  'replace',
  'switch',
  'make it',
  'make that',
  'set it',
  'rather',
  'better yet',
  'correction',
  'scratch that',
  'oops',
  'sorry',
  'my bad',
  'meant',
  'i mean',
  'should be',
  'needs to be',
  'different',
  'another',
  // Vietnamese corrections
  'thực ra',
  'thật ra',
  'đổi',
  'sửa',
  'chỉnh',
  'thay đổi',
  'thay',
  'thành',
  'lại là',
  'đúng ra',
  'ý tôi là',
  'lộn',
  // Spoken number words (English + Vietnamese)
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
  'hundred',
  'thousand',
  'million',
  'billion',
  'first',
  'second',
  'third',
  'fourth',
  'fifth',
  'một',
  'hai',
  'ba',
  'bốn',
  'tư',
  'năm',
  'sáu',
  'bảy',
  'tám',
  'chín',
  'mười',
  'trăm',
  'nghìn',
  'ngàn',
  'triệu',
  'tỷ',
  // Dates, weekdays, months, relative times
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'mon',
  'tue',
  'tues',
  'wed',
  'thu',
  'thur',
  'thurs',
  'fri',
  'sat',
  'sun',
  'january',
  'february',
  'march',
  'april',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
  'today',
  'tomorrow',
  'yesterday',
  'tonight',
  'morning',
  'afternoon',
  'evening',
  'noon',
  'midnight',
  'next week',
  'next month',
  'pm',
  'am',
  'thứ hai',
  'thứ ba',
  'thứ tư',
  'thứ năm',
  'thứ sáu',
  'thứ bảy',
  'chủ nhật',
  'tháng',
  'hôm nay',
  'ngày mai',
  'hôm qua',
  'tuần sau',
  'tháng sau',
  'giờ',
  'phút',
  'ngày',
]);

const VALUE_SYMBOL_OR_DIGIT_RE = /[\p{Nd}@$€£¥₫%]/u;

const EXPLICIT_CONFIRM_ANCHORS = [
  'go ahead',
  'đồng ý',
  'xác nhận',
  'confirmed',
  'confirm',
  'correct',
  'yes',
] as const;

const EXPLICIT_ANCHOR_GLOBAL_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${EXPLICIT_CONFIRM_ANCHORS.map((p) => p.replace(/\s+/g, '\\s+')).join('|')})(?![\\p{L}\\p{N}_])`,
  'giu'
);

/**
 * Only benign politeness/framing words may accompany an explicit confirmation anchor.
 * Any extraneous noun/verb (e.g. "yes, send it to Bob") is rejected fail-closed.
 */
const BENIGN_FILLER_TOKENS = new Set([
  // English polite fillers
  'please',
  'i',
  'we',
  'that',
  "that's",
  'thats',
  'it',
  "it's",
  'its',
  'is',
  'all',
  'looks',
  'sounds',
  'good',
  'great',
  'right',
  'thanks',
  'thank',
  'you',
  'and',
  'do',
  'proceed',
  'now',
  'yep',
  'yeah',
  'ok',
  'okay',
  'sure',
  'for',
  'me',
  // Vietnamese polite fillers
  'vâng',
  'dạ',
  'tôi',
  'mình',
  'em',
  'anh',
  'chị',
  'ạ',
  'nhé',
  'nha',
  'đi',
  'luôn',
  'rồi',
  'đúng',
  'oke',
]);

function normalizeUtteranceText(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .normalize('NFC')
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministic confirmation classifier (Rule 4).
 * Fail-closed: rejects empty text, questions, negations, hedges/stalls,
 * numbers/dates/corrections, and unexpected payload-bearing instructions.
 */
export function classifyConfirmationUtterance(raw: string): ConfirmationClassification {
  const normalized = normalizeUtteranceText(typeof raw === 'string' ? raw : '');
  if (!normalized) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'EMPTY_UTTERANCE',
      reason: 'Confirmation utterance is empty or missing.',
    };
  }

  if (normalized.length > MAX_CONFIRMATION_UTTERANCE_CHARS) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'UTTERANCE_TOO_LONG',
      reason: `Confirmation utterance exceeds ${MAX_CONFIRMATION_UTTERANCE_CHARS} characters; require a concise explicit confirmation.`,
    };
  }

  const lower = normalized.toLocaleLowerCase('vi');

  if (/[?\uFF1F\u061F]/.test(lower)) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'QUESTION_UTTERANCE',
      reason: `Utterance "${normalized}" is a question and cannot authorize a write.`,
    };
  }

  const lowerNoLeadPunct = lower.replace(/^[\s"'([{]+/, '');
  const firstTokenMatch = QUESTION_START_RE.exec(lowerNoLeadPunct);
  if ((firstTokenMatch && firstTokenMatch.index === 0) || INVERTED_QUESTION_CLAUSE_RE.test(lower)) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'QUESTION_UTTERANCE',
      reason: `Utterance "${normalized}" is phrased as a question and cannot authorize a write.`,
    };
  }

  if (NEGATION_RE.test(lower)) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'NEGATED_UTTERANCE',
      reason: `Utterance "${normalized}" contains a negation or cancellation phrase.`,
    };
  }

  if (VIETNAMESE_QUESTION_TAIL_RE.test(lower)) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'QUESTION_UTTERANCE',
      reason: `Utterance "${normalized}" contains an interrogative marker.`,
    };
  }

  if (HEDGE_OR_DELAY_RE.test(lower)) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'HEDGED_OR_AMBIGUOUS',
      reason: `Utterance "${normalized}" is hedged, conditional, or asks to wait/check.`,
    };
  }

  if (VALUE_SYMBOL_OR_DIGIT_RE.test(lower) || CORRECTION_OR_VALUE_RE.test(lower)) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'CORRECTION_OR_VALUE_CHANGE',
      reason: `Utterance "${normalized}" contains a correction, number, date, or value change.`,
    };
  }

  const matchedAnchors: string[] = [];
  const remainder = lower.replace(EXPLICIT_ANCHOR_GLOBAL_RE, (match) => {
    matchedAnchors.push(match.replace(/\s+/g, ' '));
    return ' ';
  });

  if (matchedAnchors.length === 0) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'NOT_EXPLICIT_CONFIRMATION',
      reason: `Utterance "${normalized}" does not contain an explicit confirmation ("yes", "confirm", "go ahead", "correct", "đồng ý", "xác nhận").`,
    };
  }

  const leftoverTokens = remainder
    .replace(/[.,!;:"()[\]{}\-–—/\\]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const unexpected = leftoverTokens.filter((token) => !BENIGN_FILLER_TOKENS.has(token));
  if (unexpected.length > 0) {
    return {
      accepted: false,
      normalizedUtterance: normalized,
      code: 'UNEXPECTED_CONTENT_OR_INSTRUCTION',
      reason: `Utterance "${normalized}" includes extra unverified terms (${unexpected.join(', ')}); re-readback and confirm clearly.`,
    };
  }

  return {
    accepted: true,
    normalizedUtterance: normalized,
    matchedAnchors,
  };
}

/** Boolean helper for Rule 4 explicit confirmation validation. */
export function isExplicitConfirmationUtterance(raw: string): boolean {
  return classifyConfirmationUtterance(raw).accepted;
}

// ---------------------------------------------------------------------------
// WriteGate: 6-Rule Deterministic Runtime Confirmation & Idempotency Machine
// ---------------------------------------------------------------------------

export class WriteGate {
  private readonly now: () => number;
  private readonly proposalTtlMs: number;
  private readonly ledgerTtlMs: number;
  private readonly maxProposals: number;
  private readonly maxLedgerEntries: number;

  private readonly proposals = new Map<string, StagedProposal>();
  private readonly ledger = new Map<string, LedgerRecord>();
  private readonly inFlightByIdempotency = new Map<string, Promise<WriteAuditReceipt<unknown>>>();
  private readonly inFlightByProposalSlot = new Set<string>();
  private readonly lastConsumedUtteranceAtBySession = new Map<string, number>();
  private readonly latestReadbackAtBySession = new Map<string, number>();
  private revisionCounter = 0;

  constructor(options: WriteGateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.proposalTtlMs = options.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS;
    this.ledgerTtlMs = options.ledgerTtlMs ?? DEFAULT_LEDGER_TTL_MS;
    this.maxProposals = options.maxProposals ?? DEFAULT_MAX_PROPOSALS;
    this.maxLedgerEntries = options.maxLedgerEntries ?? DEFAULT_MAX_LEDGER_ENTRIES;
  }

  private slotKey(sessionId: string, toolName: string): string {
    return JSON.stringify([sessionId.normalize('NFC').trim(), toolName.normalize('NFC').trim()]);
  }

  private enforceProposalBound(): void {
    if (this.proposals.size < this.maxProposals) return;
    this.prune();
    while (this.proposals.size >= this.maxProposals) {
      const oldestKey = this.proposals.keys().next().value;
      if (oldestKey === undefined) break;
      this.proposals.delete(oldestKey);
    }
  }

  private enforceLedgerBound(): void {
    if (this.ledger.size < this.maxLedgerEntries) return;
    this.prune();
    while (this.ledger.size >= this.maxLedgerEntries) {
      const oldestKey = this.ledger.keys().next().value;
      if (oldestKey === undefined) break;
      this.ledger.delete(oldestKey);
    }
  }

  private recordConsumedUtterance(sessionId: string, utteranceAtMs: number): void {
    const prev = this.lastConsumedUtteranceAtBySession.get(sessionId);
    if (prev === undefined || utteranceAtMs > prev) {
      if (this.lastConsumedUtteranceAtBySession.size >= this.maxLedgerEntries && !this.lastConsumedUtteranceAtBySession.has(sessionId)) {
        const oldest = this.lastConsumedUtteranceAtBySession.keys().next().value;
        if (oldest !== undefined) this.lastConsumedUtteranceAtBySession.delete(oldest);
      }
      this.lastConsumedUtteranceAtBySession.set(sessionId, utteranceAtMs);
    }
  }

  private recordSessionReadback(sessionId: string, readbackAtMs: number): void {
    const prev = this.latestReadbackAtBySession.get(sessionId);
    if (prev === undefined || readbackAtMs > prev) {
      if (this.latestReadbackAtBySession.size >= this.maxLedgerEntries && !this.latestReadbackAtBySession.has(sessionId)) {
        const oldest = this.latestReadbackAtBySession.keys().next().value;
        if (oldest !== undefined) this.latestReadbackAtBySession.delete(oldest);
      }
      this.latestReadbackAtBySession.set(sessionId, readbackAtMs);
    }
  }

  /**
   * Rule 1: Stages a normalized tool proposal with a deterministic human readback string
   * and `readbackAtMs`. Supersedes and invalidates ALL older pending proposals in the same
   * `sessionId` so a caller's confirmation to the latest readback can never execute an older target.
   */
  stageProposal(input: StageProposalInput): StagedProposal {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.normalize('NFC').trim() : '';
    const toolName = typeof input.toolName === 'string' ? input.toolName.normalize('NFC').trim() : '';
    if (!sessionId) throw new TypeError('stageProposal requires a non-empty sessionId.');
    if (!toolName) throw new TypeError('stageProposal requires a non-empty toolName.');

    const wallNow = this.now();
    const readbackAtMs = input.readbackAtMs ?? wallNow;
    if (typeof readbackAtMs !== 'number' || !Number.isFinite(readbackAtMs) || readbackAtMs < 0) {
      throw new TypeError('stageProposal requires a finite non-negative readbackAtMs.');
    }

    const ttlMs = input.ttlMs ?? this.proposalTtlMs;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TypeError('stageProposal requires a positive finite ttlMs.');
    }

    const normalizedArgs = normalizeArgs(input.args);
    const argsHash = computeArgsHash(normalizedArgs);
    const readbackText = (input.formatReadback ?? formatDefaultReadback)(toolName, cloneJsonSafe(normalizedArgs));
    const revision = ++this.revisionCounter;
    const proposalId = `prop_${sha256Hex(
      JSON.stringify([sessionId, toolName, argsHash, readbackAtMs, revision])
    ).slice(0, 16)}`;

    const proposal: StagedProposal = {
      proposalId,
      sessionId,
      toolName,
      normalizedArgs,
      argsHash,
      readbackText,
      readbackAtMs,
      stagedAtWallClockMs: wallNow,
      ttlMs,
      expiresAtMs: readbackAtMs + ttlMs,
      revision,
    };

    // Audit fix #14: enforce single active proposal per session (supersede any older pending targets)
    this.invalidateSession(sessionId);
    this.recordSessionReadback(sessionId, readbackAtMs);
    this.enforceProposalBound();
    this.proposals.set(this.slotKey(sessionId, toolName), proposal);
    return cloneJsonSafe(proposal);
  }

  /** Returns the currently staged (non-expired) proposal for `(sessionId, toolName)`, if any. */
  getPendingProposal(sessionId: string, toolName: string): StagedProposal | null {
    const key = this.slotKey(sessionId, toolName);
    const proposal = this.proposals.get(key);
    if (!proposal) return null;
    if (this.now() > proposal.stagedAtWallClockMs + proposal.ttlMs) {
      this.proposals.delete(key);
      return null;
    }
    return cloneJsonSafe(proposal);
  }

  /** Invalidates a specific staged proposal (e.g. after caller edit or cancellation). */
  invalidateProposal(sessionId: string, toolName: string): boolean {
    return this.proposals.delete(this.slotKey(sessionId, toolName));
  }

  /** Invalidates all pending proposals for a session (e.g. on voice barge-in or disconnect). */
  invalidateSession(sessionId: string): number {
    const normalizedSession = sessionId.normalize('NFC').trim();
    let count = 0;
    for (const [key, proposal] of this.proposals) {
      if (proposal.sessionId === normalizedSession) {
        this.proposals.delete(key);
        count += 1;
      }
    }
    return count;
  }

  /** Looks up a live cached `WriteAuditReceipt` by exact `(sessionId, toolName, args)`. */
  getReceipt<TResult = unknown>(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>
  ): WriteAuditReceipt<TResult> | null {
    const argsHash = computeArgsHash(args);
    const idempotencyKey = computeIdempotencyKey(sessionId, toolName, argsHash);
    return this.getReceiptByKey<TResult>(idempotencyKey);
  }

  /** Looks up a live cached `WriteAuditReceipt` by its SHA-256 `idempotencyKey`. */
  getReceiptByKey<TResult = unknown>(idempotencyKey: string): WriteAuditReceipt<TResult> | null {
    const rec = this.ledger.get(idempotencyKey);
    if (!rec) return null;
    if (this.now() > rec.expiresAtWallClockMs) {
      this.ledger.delete(idempotencyKey);
      return null;
    }
    return cloneJsonSafe(rec.receipt) as WriteAuditReceipt<TResult>;
  }

  /** Removes expired proposals and expired idempotency receipts. */
  prune(): { expiredProposals: number; expiredReceipts: number } {
    const now = this.now();
    let expiredProposals = 0;
    let expiredReceipts = 0;

    for (const [k, p] of this.proposals) {
      if (now > p.stagedAtWallClockMs + p.ttlMs) {
        this.proposals.delete(k);
        expiredProposals += 1;
      }
    }
    for (const [k, r] of this.ledger) {
      if (now > r.expiresAtWallClockMs) {
        this.ledger.delete(k);
        expiredReceipts += 1;
      }
    }
    return { expiredProposals, expiredReceipts };
  }

  getStats(): { pendingProposals: number; ledgerReceipts: number; inFlightExecutions: number } {
    return {
      pendingProposals: this.proposals.size,
      ledgerReceipts: this.ledger.size,
      inFlightExecutions: this.inFlightByIdempotency.size,
    };
  }

  /**
   * Enforces Rules 2–6 synchronously before invoking `execute`, preventing race conditions,
   * parameter drift, stale/hedged consent, and duplicate side effects.
   */
  async executeWrite<TResult = unknown>(input: ExecuteWriteInput<TResult>): Promise<WriteGateDecision<TResult>> {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.normalize('NFC').trim() : '';
    const toolName = typeof input.toolName === 'string' ? input.toolName.normalize('NFC').trim() : '';
    if (!sessionId || !toolName || typeof input.execute !== 'function') {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'INVALID_INPUT',
        reason: 'executeWrite requires non-empty sessionId, toolName, and an execute callback.',
        llmInstruction: 'Provide valid sessionId, toolName, and execute handler before running a write.',
        requiresFreshReadback: true,
      };
    }

    let normalizedArgs: Record<string, unknown>;
    let argsHash: string;
    try {
      normalizedArgs = normalizeArgs(input.args);
      argsHash = computeArgsHash(normalizedArgs);
    } catch (err) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'INVALID_INPUT',
        reason: err instanceof Error ? err.message : 'Invalid tool arguments.',
        llmInstruction: 'Fix invalid tool arguments, re-stage the proposal, and obtain fresh confirmation.',
        requiresFreshReadback: true,
      };
    }

    const idempotencyKey = computeIdempotencyKey(sessionId, toolName, argsHash);

    // -----------------------------------------------------------------------
    // Rule 6: SHA-256 Idempotency Ledger (committed cache + in-flight dedup)
    // -----------------------------------------------------------------------
    const cachedReceipt = this.getReceiptByKey<TResult>(idempotencyKey);
    if (cachedReceipt) {
      return {
        allowed: false,
        executed: false,
        duplicate: true,
        code: 'DUPLICATE_IDEMPOTENT_REPLAY',
        reason: `Duplicate write rejected for (${sessionId}, ${toolName}); returning cached receipt ${cachedReceipt.receiptId}.`,
        receipt: cachedReceipt,
      };
    }

    const existingInFlight = this.inFlightByIdempotency.get(idempotencyKey);
    if (existingInFlight) {
      try {
        const settledReceipt = (await existingInFlight) as WriteAuditReceipt<TResult>;
        return {
          allowed: false,
          executed: false,
          duplicate: true,
          code: 'DUPLICATE_IDEMPOTENT_REPLAY',
          reason: `Concurrent duplicate write deduplicated for (${sessionId}, ${toolName}); returning receipt ${settledReceipt.receiptId}.`,
          receipt: cloneJsonSafe(settledReceipt),
        };
      } catch (err) {
        return {
          allowed: false,
          executed: false,
          duplicate: false,
          code: 'EXECUTION_FAILED',
          reason: `Concurrent in-flight execution failed: ${err instanceof Error ? err.message : String(err)}`,
          llmInstruction: 'The write did not complete. Verify downstream state, re-stage, and ask for fresh confirmation.',
          requiresFreshReadback: true,
        };
      }
    }

    const slot = this.slotKey(sessionId, toolName);
    if (this.inFlightByProposalSlot.has(slot)) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'PROPOSAL_IN_FLIGHT',
        reason: `Another write for (${sessionId}, ${toolName}) is already in flight.`,
        llmInstruction: 'Wait for the current write to finish before proposing another mutation.',
        requiresFreshReadback: true,
      };
    }

    // -----------------------------------------------------------------------
    // Rule 2: Must have a staged proposal for this (sessionId, toolName)
    // -----------------------------------------------------------------------
    const proposal = this.proposals.get(slot);
    if (!proposal) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'NO_STAGED_PROPOSAL',
        reason: `No staged proposal exists for (${sessionId}, ${toolName}).`,
        llmInstruction:
          'BLOCKED: Call stageProposal first, read the returned summary aloud to the caller, and wait for an explicit confirmation in the next turn.',
        requiresFreshReadback: true,
      };
    }

    if (input.proposalId !== undefined && input.proposalId !== proposal.proposalId) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'PROPOSAL_ID_MISMATCH',
        reason: `Proposal ID "${input.proposalId}" does not match active proposal "${proposal.proposalId}".`,
        llmInstruction: 'Read back the latest staged proposal and collect fresh confirmation before executing.',
        requiresFreshReadback: true,
      };
    }

    const wallNow = this.now();
    if (wallNow > proposal.stagedAtWallClockMs + proposal.ttlMs) {
      this.proposals.delete(slot);
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'PROPOSAL_EXPIRED',
        reason: `Staged proposal ${proposal.proposalId} expired after ${proposal.ttlMs}ms.`,
        llmInstruction: 'The confirmation window expired. Re-stage the proposal, read it back, and ask again.',
        requiresFreshReadback: true,
        invalidatedProposalId: proposal.proposalId,
      };
    }

    // -----------------------------------------------------------------------
    // Rule 5: Parameter-drift protection (canonical JSON SHA-256 must match)
    // -----------------------------------------------------------------------
    if (!safeEqualHex(argsHash, proposal.argsHash)) {
      this.proposals.delete(slot);
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'PARAMETER_DRIFT',
        reason: `Parameter drift detected for ${toolName}: staged hash ${proposal.argsHash} !== execution hash ${argsHash}. Proposal invalidated.`,
        llmInstruction:
          'PARAMETER DRIFT BLOCKED: Arguments changed since readback. The prior proposal has been invalidated. Call stageProposal with the exact new arguments, read them back, and obtain fresh confirmation.',
        requiresFreshReadback: true,
        invalidatedProposalId: proposal.proposalId,
      };
    }

    // -----------------------------------------------------------------------
    // Rule 3: Confirmation utterance MUST occur strictly after readbackAtMs
    // -----------------------------------------------------------------------
    const utteranceAtMs = input.utteranceAtMs;
    if (typeof utteranceAtMs !== 'number' || !Number.isFinite(utteranceAtMs) || utteranceAtMs < 0) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'INVALID_TIMESTAMP',
        reason: `Invalid confirmation utterance timestamp: ${String(utteranceAtMs)}.`,
        llmInstruction: 'Missing valid caller utterance timestamp. Wait for the caller to confirm after readback.',
        requiresFreshReadback: false,
      };
    }

    const latestSessionReadback = this.latestReadbackAtBySession.get(sessionId);
    const requiredAfterMs =
      latestSessionReadback !== undefined
        ? Math.max(proposal.readbackAtMs, latestSessionReadback)
        : proposal.readbackAtMs;

    if (utteranceAtMs <= requiredAfterMs) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'PREMATURE_CONFIRMATION',
        reason: `Caller utterance timestamp (${utteranceAtMs}) must be strictly after latest readbackAtMs (${requiredAfterMs}).`,
        llmInstruction:
          'BLOCKED: The confirmation utterance occurred before or during readback. Finish reading back the proposal and wait for a new confirmation utterance.',
        requiresFreshReadback: false,
      };
    }

    if (utteranceAtMs > proposal.expiresAtMs) {
      this.proposals.delete(slot);
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'PROPOSAL_EXPIRED',
        reason: `Confirmation utterance (${utteranceAtMs}) arrived after proposal expiry (${proposal.expiresAtMs}).`,
        llmInstruction: 'The proposal expired before confirmation. Re-stage and read back the proposal again.',
        requiresFreshReadback: true,
        invalidatedProposalId: proposal.proposalId,
      };
    }

    const lastConsumedAt = this.lastConsumedUtteranceAtBySession.get(sessionId);
    if (lastConsumedAt !== undefined && utteranceAtMs <= lastConsumedAt) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'CONFIRMATION_ALREADY_CONSUMED',
        reason: `Utterance timestamp (${utteranceAtMs}) was already consumed by an earlier write (<= ${lastConsumedAt}).`,
        llmInstruction:
          'BLOCKED: A single confirmation cannot authorize multiple writes. Ask the caller for a fresh confirmation.',
        requiresFreshReadback: false,
      };
    }

    // -----------------------------------------------------------------------
    // Rule 4: Explicit, unambiguous confirmation utterance (EN + VI)
    // -----------------------------------------------------------------------
    const classification = classifyConfirmationUtterance(input.utterance);
    if (!classification.accepted) {
      const mustInvalidate =
        classification.code === 'NEGATED_UTTERANCE' ||
        classification.code === 'CORRECTION_OR_VALUE_CHANGE';
      if (mustInvalidate) {
        this.proposals.delete(slot);
      }
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: classification.code,
        reason: classification.reason,
        llmInstruction: mustInvalidate
          ? 'BLOCKED: The caller negated or changed the request. Update arguments if needed, call stageProposal again, and read back the updated details.'
          : 'BLOCKED: The caller did not give a clear explicit confirmation. Do not execute. Ask them to clearly say "yes" / "confirm" (or "đồng ý" / "xác nhận") or tell you what to change.',
        requiresFreshReadback: mustInvalidate,
        ...(mustInvalidate ? { invalidatedProposalId: proposal.proposalId } : {}),
      };
    }

    // -----------------------------------------------------------------------
    // Atomic commit phase: consume proposal, reserve consent timestamp, and
    // lock in-flight SYNCHRONOUSLY BEFORE awaiting (prevents concurrent reuse)
    // -----------------------------------------------------------------------
    this.proposals.delete(slot);
    this.recordConsumedUtterance(sessionId, utteranceAtMs);
    this.inFlightByProposalSlot.add(slot);

    const executionPromise = (async (): Promise<WriteAuditReceipt<TResult>> => {
      const committedResult = await input.execute(cloneJsonSafe(proposal.normalizedArgs));
      const committedAtMs = this.now();
      const receiptId = `rcpt_${sha256Hex(`${idempotencyKey}:${committedAtMs}:${proposal.proposalId}`).slice(0, 16)}`;

      const receiptBody: Omit<WriteAuditReceipt<TResult>, 'receiptHash'> = {
        receiptId,
        idempotencyKey,
        sessionId,
        toolName,
        proposalId: proposal.proposalId,
        argsHash,
        normalizedArgs: cloneJsonSafe(proposal.normalizedArgs),
        readbackText: proposal.readbackText,
        readbackAtMs: proposal.readbackAtMs,
        utterance: classification.normalizedUtterance,
        utteranceAtMs,
        committedAtMs,
        result: cloneJsonSafe(committedResult),
      };

      const receipt: WriteAuditReceipt<TResult> = {
        ...receiptBody,
        receiptHash: computeReceiptHash(receiptBody),
      };

      this.enforceLedgerBound();
      this.ledger.set(idempotencyKey, {
        receipt: cloneJsonSafe(receipt),
        expiresAtWallClockMs: committedAtMs + this.ledgerTtlMs,
      });
      return receipt;
    })();

    this.inFlightByIdempotency.set(idempotencyKey, executionPromise);

    try {
      const receipt = await executionPromise;
      return {
        allowed: true,
        executed: true,
        duplicate: false,
        code: 'EXECUTED',
        receipt: cloneJsonSafe(receipt),
      };
    } catch (err) {
      return {
        allowed: false,
        executed: false,
        duplicate: false,
        code: 'EXECUTION_FAILED',
        reason: `Underlying tool execution failed: ${err instanceof Error ? err.message : String(err)}`,
        llmInstruction:
          'Tool execution threw an error and was not marked committed. Verify downstream state before re-staging and re-confirming.',
        requiresFreshReadback: true,
        invalidatedProposalId: proposal.proposalId,
      };
    } finally {
      this.inFlightByIdempotency.delete(idempotencyKey);
      this.inFlightByProposalSlot.delete(slot);
    }
  }
}
