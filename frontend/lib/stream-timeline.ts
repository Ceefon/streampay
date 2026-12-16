/**
 * Stream detail timeline model (#840).
 *
 * Merges indexer/contract events into one chronological, verifiable
 * timeline: creation, top-ups, pauses, rate changes, withdrawals
 * (including `withdraw_many` batch summaries), transfers, disputes, and
 * terminal events, with running withdrawn/claimable/refundable totals
 * after each event and the accrual segment since the previous event.
 *
 * Data honesty: this module never fabricates entries. When the indexer is
 * unavailable the caller renders {@link buildFallbackTimeline} — a single
 * clearly-labelled contract-read snapshot, not invented history — and
 * {@link assessTimelineFreshness} drives the stale/lagging badge.
 * Unknown/future event types render generically and never crash.
 *
 * Accrual between events uses `streamedAt` (lib/oracle.ts), the
 * vector-tested mirror of the contract formula (floor division, clamp),
 * over *active* seconds (paused intervals excluded; resume extends the
 * end time onchain). Authoritative event fields (`withdrawn_total`,
 * `new_deposit`, cancel amounts) win over derived values where present.
 */

import { streamedAt } from "./oracle.ts";
import type { StreamView } from "./stream-types.ts";

/** Raw event as served by the indexer replay/SSE surfaces. */
export interface TimelineSourceEvent {
  seq?: number;
  id?: string;
  event_id?: string;
  /** snake_case event key (`stream_created`, `withdrawn`, …). */
  name?: string;
  eventType?: string;
  ledger: number;
  ledger_closed_at?: string;
  ledgerClosedAt?: string;
  tx_hash?: string | null;
  txHash?: string | null;
  payload?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

export type TimelineKind =
  | "created"
  | "topped_up"
  | "withdrawn"
  | "paused"
  | "resumed"
  | "rate_change_proposed"
  | "rate_change_accepted"
  | "transfer"
  | "dispute"
  | "cancelled"
  | "depleted"
  | "swept"
  | "snapshot"
  | "generic";

export interface TimelineTotals {
  deposit: bigint;
  withdrawn: bigint;
  accrued: bigint;
  claimable: bigint;
  refundable: bigint;
}

export interface AccrualSegment {
  fromSeconds: bigint;
  toSeconds: bigint;
  /** Seconds accrual was running (paused time excluded). */
  activeSeconds: bigint;
  accruedDelta: bigint;
  /** deposit / duration at segment start, floor division. */
  ratePerSecond: bigint;
}

export interface TimelineEntry {
  id: string;
  kind: TimelineKind;
  rawType: string;
  ledger: number;
  /** Ledger close time (ISO), labelled as ledger time in the UI. */
  ledgerClosedAt: string;
  timestampSeconds: bigint;
  actor: string | null;
  amount: bigint | null;
  txHash: string | null;
  totalsAfter: TimelineTotals;
  segmentBefore: AccrualSegment | null;
}

const KIND_BY_TYPE: Record<string, TimelineKind> = {
  stream_created: "created",
  template_instantiated: "created",
  streams_created: "created",
  stream_topped_up: "topped_up",
  withdrawn: "withdrawn",
  batch_withdraw_summary: "withdrawn",
  sponsor_claim: "withdrawn",
  stream_paused: "paused",
  stream_resumed: "resumed",
  rate_change_proposed: "rate_change_proposed",
  rate_change_accepted: "rate_change_accepted",
  ownership_proposed: "transfer",
  ownership_accepted: "transfer",
  sender_transfer_proposed: "transfer",
  sender_transferred: "transfer",
  sender_transfer_expired: "transfer",
  stream_refund_target_changed: "transfer",
  dispute_raised: "dispute",
  dispute_resolved: "dispute",
  dispute_expired: "dispute",
  stream_cancelled: "cancelled",
  stream_swept: "swept",
};

function bigintField(data: Record<string, unknown>, ...names: string[]): bigint | null {
  for (const name of names) {
    const value = data[name];
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value));
    if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  }
  return null;
}

function stringField(data: Record<string, unknown>, ...names: string[]): string | null {
  for (const name of names) {
    const value = data[name];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

interface State {
  deposit: bigint;
  withdrawn: bigint;
  startTime: bigint;
  endTime: bigint;
  paused: boolean;
  pauseStartedAt: bigint | null;
  /** Active (non-paused) seconds accumulated up to `lastEventAt`. */
  activeSeconds: bigint;
  lastEventAt: bigint | null;
  terminal: boolean;
}

function accruedAt(state: State, at: bigint): bigint {
  const duration = state.endTime - state.startTime;
  if (duration <= 0n || state.deposit <= 0n) return 0n;
  let active = state.activeSeconds;
  if (!state.paused && state.lastEventAt !== null && at > state.lastEventAt) {
    active += at - state.lastEventAt;
  }
  if (active > duration) active = duration;
  if (active < 0n) active = 0n;
  try {
    return streamedAt(state.deposit, duration, active);
  } catch {
    return state.deposit;
  }
}

function totals(state: State, at: bigint): TimelineTotals {
  const accrued = accruedAt(state, at);
  const claimable = state.terminal
    ? 0n
    : accrued > state.withdrawn
      ? accrued - state.withdrawn
      : 0n;
  const refundable = state.terminal
    ? 0n
    : state.deposit > accrued
      ? state.deposit - accrued
      : 0n;
  return {
    deposit: state.deposit,
    withdrawn: state.withdrawn,
    accrued,
    claimable,
    refundable,
  };
}

/**
 * Build the timeline from raw indexer events (any order; sorted by ledger,
 * then seq, then id — so core + admin events interleave by ledger order).
 * Duplicate ids are dropped (at-least-once replay).
 */
export function buildTimeline(
  events: readonly TimelineSourceEvent[],
  streamId?: string
): TimelineEntry[] {
  const normalized = events
    .map((event) => {
      const rawType = event.name ?? event.eventType ?? "unknown";
      const ledgerClosedAt = event.ledger_closed_at ?? event.ledgerClosedAt ?? "";
      const parsed = Date.parse(ledgerClosedAt);
      return {
        id: event.event_id ?? event.id ?? `${event.ledger}:${rawType}`,
        rawType,
        ledger: event.ledger,
        seq: event.seq ?? 0,
        ledgerClosedAt,
        timestampSeconds: Number.isNaN(parsed) ? 0n : BigInt(Math.floor(parsed / 1000)),
        txHash: event.tx_hash ?? event.txHash ?? null,
        data: event.payload ?? event.data ?? {},
      };
    })
    .sort(
      (a, b) =>
        a.ledger - b.ledger || a.seq - b.seq || a.id.localeCompare(b.id)
    );

  const state: State = {
    deposit: 0n,
    withdrawn: 0n,
    startTime: 0n,
    endTime: 0n,
    paused: false,
    pauseStartedAt: null,
    activeSeconds: 0n,
    lastEventAt: null,
    terminal: false,
  };
  const seen = new Set<string>();
  const entries: TimelineEntry[] = [];

  for (const event of normalized) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    const at = event.timestampSeconds;
    const data = event.data;

    // Accrual segment since the previous event (before applying this one).
    let segmentBefore: AccrualSegment | null = null;
    if (state.lastEventAt !== null && state.deposit > 0n) {
      const before = accruedAt(state, state.lastEventAt);
      const after = accruedAt(state, at);
      const duration = state.endTime - state.startTime;
      segmentBefore = {
        fromSeconds: state.lastEventAt,
        toSeconds: at,
        activeSeconds: state.paused
          ? 0n
          : at > state.lastEventAt
            ? at - state.lastEventAt
            : 0n,
        accruedDelta: after > before ? after - before : 0n,
        ratePerSecond: duration > 0n ? state.deposit / duration : 0n,
      };
      if (!state.paused && at > state.lastEventAt) {
        state.activeSeconds += at - state.lastEventAt;
      }
    }

    let actor: string | null = null;
    let amount: bigint | null = null;
    const kind = KIND_BY_TYPE[event.rawType] ?? "generic";

    switch (event.rawType) {
      case "stream_created":
      case "template_instantiated": {
        state.deposit = bigintField(data, "deposit") ?? state.deposit;
        state.startTime = bigintField(data, "start_time", "startTime") ?? at;
        state.endTime =
          bigintField(data, "end_time", "endTime") ??
          state.startTime + (bigintField(data, "duration") ?? 0n);
        state.activeSeconds = 0n;
        actor = stringField(data, "sender");
        amount = state.deposit;
        break;
      }
      case "stream_topped_up": {
        amount = bigintField(data, "amount");
        const newDeposit = bigintField(data, "new_deposit", "newDeposit");
        state.deposit =
          newDeposit ?? state.deposit + (amount ?? 0n);
        actor = stringField(data, "sender");
        break;
      }
      case "withdrawn":
      case "sponsor_claim": {
        amount = bigintField(data, "amount");
        const total = bigintField(data, "withdrawn_total", "withdrawnTotal");
        state.withdrawn = total ?? state.withdrawn + (amount ?? 0n);
        actor = stringField(data, "recipient", "beneficiary");
        break;
      }
      case "batch_withdraw_summary": {
        // withdraw_many summary from the admin contract: pick this stream.
        const settled = Array.isArray(data.settled) ? data.settled : [];
        for (const item of settled) {
          if (typeof item !== "object" || item === null) continue;
          const record = item as Record<string, unknown>;
          const id = record.stream_id ?? record.streamId;
          if (streamId === undefined || String(id) === streamId) {
            amount = bigintField(record, "amount");
            if (amount !== null) state.withdrawn += amount;
          }
        }
        actor = stringField(data, "recipient");
        break;
      }
      case "stream_paused": {
        state.paused = true;
        state.pauseStartedAt = bigintField(data, "paused_at", "pausedAt") ?? at;
        break;
      }
      case "stream_resumed": {
        state.paused = false;
        state.pauseStartedAt = null;
        const newEnd = bigintField(data, "new_end_time", "newEndTime");
        if (newEnd !== null) state.endTime = newEnd;
        break;
      }
      case "rate_change_proposed": {
        actor = stringField(data, "proposed_by", "proposedBy");
        amount = bigintField(data, "amount_per_second", "amountPerSecond");
        break;
      }
      case "rate_change_accepted": {
        actor = stringField(data, "accepted_by", "acceptedBy");
        amount = bigintField(data, "new_amount_per_second", "newAmountPerSecond");
        const deposit = bigintField(data, "deposit");
        if (deposit !== null) state.deposit = deposit;
        break;
      }
      case "dispute_raised":
      case "dispute_resolved":
      case "dispute_expired": {
        actor = stringField(data, "recipient", "sender");
        amount = bigintField(data, "bond", "recipient_share", "sender_share");
        break;
      }
      case "stream_cancelled": {
        actor = stringField(data, "cancelled_by", "cancelledBy");
        const recipientAmount = bigintField(data, "recipient_amount", "recipientAmount");
        amount = recipientAmount;
        if (recipientAmount !== null) state.withdrawn += recipientAmount;
        state.terminal = true;
        break;
      }
      case "stream_swept": {
        actor = stringField(data, "refund_target", "refundTarget");
        state.terminal = true;
        break;
      }
      default: {
        actor = stringField(
          data,
          "sender",
          "recipient",
          "actor",
          "proposed_by",
          "accepted_by",
          "sender_from",
          "current_owner",
          "previous_target"
        );
        amount = bigintField(data, "amount", "deposit", "refund");
        break;
      }
    }

    state.lastEventAt = at;
    entries.push({
      id: event.id,
      kind,
      rawType: event.rawType,
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      timestampSeconds: at,
      actor,
      amount,
      txHash: event.txHash,
      totalsAfter: totals(state, at),
      segmentBefore,
    });
  }
  return entries;
}

/**
 * Indexer-down fallback: one labelled contract-read snapshot entry with
 * current totals. No history is invented.
 */
export function buildFallbackTimeline(
  stream: StreamView,
  nowSeconds: bigint
): TimelineEntry[] {
  const deposit = BigInt(stream.deposit);
  const withdrawn = BigInt(stream.withdrawn);
  const duration = BigInt(stream.endTime - stream.startTime);
  const elapsed =
    nowSeconds <= BigInt(stream.startTime)
      ? 0n
      : nowSeconds - BigInt(stream.startTime) > duration
        ? duration
        : nowSeconds - BigInt(stream.startTime);
  let accrued = 0n;
  try {
    accrued = streamedAt(deposit, duration, elapsed);
  } catch {
    accrued = deposit;
  }
  const terminal = stream.status !== "Active";
  return [
    {
      id: `snapshot:${stream.id}`,
      kind: "snapshot",
      rawType: "contract_snapshot",
      ledger: 0,
      ledgerClosedAt: new Date(Number(nowSeconds) * 1000).toISOString(),
      timestampSeconds: nowSeconds,
      actor: null,
      amount: null,
      txHash: null,
      totalsAfter: {
        deposit,
        withdrawn,
        accrued,
        claimable: terminal || accrued <= withdrawn ? 0n : accrued - withdrawn,
        refundable: terminal || deposit <= accrued ? 0n : deposit - accrued,
      },
      segmentBefore: null,
    },
  ];
}

export type TimelineFreshness =
  | { state: "live"; lastSyncedLedger: number }
  | { state: "lagging"; lastSyncedLedger: number; tipLedger: number; lagLedgers: number }
  | { state: "unavailable"; reason: string };

/** Data-honesty assessment: lagging/unavailable is surfaced, never hidden. */
export function assessTimelineFreshness(input: {
  lastSyncedLedger: number | null;
  tipLedger: number | null;
  lagThresholdLedgers?: number;
  error?: string;
}): TimelineFreshness {
  if (input.error || input.lastSyncedLedger === null) {
    return {
      state: "unavailable",
      reason: input.error ?? "indexer history unavailable",
    };
  }
  const threshold = input.lagThresholdLedgers ?? 12;
  if (
    input.tipLedger !== null &&
    input.tipLedger - input.lastSyncedLedger > threshold
  ) {
    return {
      state: "lagging",
      lastSyncedLedger: input.lastSyncedLedger,
      tipLedger: input.tipLedger,
      lagLedgers: input.tipLedger - input.lastSyncedLedger,
    };
  }
  return { state: "live", lastSyncedLedger: input.lastSyncedLedger };
}

/** Page slice for long histories (100+ events stay responsive). */
export function paginateTimeline<T>(
  entries: readonly T[],
  page: number,
  pageSize: number
): { items: T[]; page: number; pageCount: number; total: number } {
  const size = Math.max(1, pageSize);
  const pageCount = Math.max(1, Math.ceil(entries.length / size));
  const clamped = Math.min(Math.max(0, page), pageCount - 1);
  return {
    items: entries.slice(clamped * size, clamped * size + size),
    page: clamped,
    pageCount,
    total: entries.length,
  };
}

/**
 * Relative label for a ledger timestamp. Ledger time can be ahead of the
 * local clock (skew): future timestamps clamp to "just now" rather than
 * rendering a negative age. The absolute ledger time is always shown
 * alongside in the UI.
 */
export function relativeLedgerTime(
  ledgerSeconds: bigint,
  nowSeconds: bigint
): { value: number; unit: "second" | "minute" | "hour" | "day" } {
  const diff = nowSeconds > ledgerSeconds ? Number(nowSeconds - ledgerSeconds) : 0;
  if (diff < 60) return { value: diff, unit: "second" };
  if (diff < 3600) return { value: Math.floor(diff / 60), unit: "minute" };
  if (diff < 86400) return { value: Math.floor(diff / 3600), unit: "hour" };
  return { value: Math.floor(diff / 86400), unit: "day" };
}
