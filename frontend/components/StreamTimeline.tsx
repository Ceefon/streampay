"use client";

/**
 * Stream detail timeline (#840): lifecycle events, accrual segments, and
 * settlement history from the indexer replay surface
 * (`/api/stream-history`), with running totals and tx links.
 *
 * Data honesty: indexer lag shows a stale badge with the last-synced
 * ledger; indexer-down renders a labelled contract-read snapshot instead
 * of fabricated history. Long histories paginate (50/page).
 */

import { useEffect, useMemo, useState } from "react";

import { useLocale } from "@/lib/i18n/provider";
import { explorerTxUrl } from "@/lib/network";
import {
  assessTimelineFreshness,
  buildFallbackTimeline,
  buildTimeline,
  paginateTimeline,
  type TimelineEntry,
  type TimelineFreshness,
  type TimelineSourceEvent,
} from "@/lib/stream-timeline";
import type { StreamView } from "@/lib/stream-types";

const PAGE_SIZE = 50;

export interface StreamTimelineProps {
  stream: StreamView;
  /** Asset decimals for amount formatting. */
  decimals?: number;
  /** Injectable fetcher for tests; defaults to the history proxy route. */
  fetchHistory?: (streamId: string) => Promise<{
    events: TimelineSourceEvent[];
    next_cursor: number | null;
  }>;
  /** Current tip ledger, when known, for the lagging badge. */
  tipLedger?: number | null;
}

async function defaultFetchHistory(streamId: string) {
  const events: TimelineSourceEvent[] = [];
  let after = 0;
  // Page through the replay cursor; bounded to keep the page responsive.
  for (let page = 0; page < 20; page += 1) {
    const response = await fetch(
      `/api/stream-history?stream_id=${streamId}&after=${after}&limit=250`
    );
    if (!response.ok) {
      throw new Error(`stream history unavailable (HTTP ${response.status})`);
    }
    const body = (await response.json()) as {
      events: TimelineSourceEvent[];
      next_cursor: number | null;
    };
    events.push(...body.events);
    if (body.next_cursor === null || body.events.length === 0) break;
    after = body.next_cursor;
  }
  return { events, next_cursor: after };
}

export default function StreamTimeline({
  stream,
  decimals = 7,
  fetchHistory = defaultFetchHistory,
  tipLedger = null,
}: StreamTimelineProps) {
  const { t, formatToken } = useLocale();
  const [entries, setEntries] = useState<TimelineEntry[] | null>(null);
  const [freshness, setFreshness] = useState<TimelineFreshness | null>(null);
  const [page, setPage] = useState(0);

  useEffect(() => {
    let active = true;
    fetchHistory(stream.id)
      .then(({ events }) => {
        if (!active) return;
        const built = buildTimeline(events, stream.id);
        setEntries(built);
        const lastSynced =
          built.length > 0 ? built[built.length - 1]!.ledger : null;
        setFreshness(
          assessTimelineFreshness({ lastSyncedLedger: lastSynced, tipLedger })
        );
      })
      .catch((error: unknown) => {
        if (!active) return;
        // Indexer down: labelled contract snapshot, no fabricated history.
        setEntries(
          buildFallbackTimeline(stream, BigInt(Math.floor(Date.now() / 1000)))
        );
        setFreshness({
          state: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      active = false;
    };
    // stream snapshot identity changes on poll; history is keyed by id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.id, fetchHistory, tipLedger]);

  const paged = useMemo(
    () => paginateTimeline(entries ?? [], page, PAGE_SIZE),
    [entries, page]
  );

  return (
    <section className="card" aria-label={t("timeline.title")}>
      <h2>{t("timeline.title")}</h2>
      {freshness?.state === "lagging" && (
        <p className="warn" role="status" data-testid="timeline-stale">
          {t("timeline.stale", { ledger: freshness.lastSyncedLedger })}
        </p>
      )}
      {freshness?.state === "unavailable" && (
        <p className="warn" role="status" data-testid="timeline-unavailable">
          {t("timeline.unavailable")}
        </p>
      )}
      {entries !== null && entries.length === 0 && (
        <p className="muted">{t("timeline.empty")}</p>
      )}
      <ol>
        {paged.items.map((entry) => (
          <li key={entry.id} tabIndex={0}>
            {entry.segmentBefore && entry.segmentBefore.activeSeconds > 0n && (
              <p className="muted">
                {t("timeline.segment", {
                  amount: formatToken(entry.segmentBefore.accruedDelta, decimals),
                  seconds: Number(entry.segmentBefore.activeSeconds),
                })}
              </p>
            )}
            <p>
              <strong>
                {entry.kind === "snapshot"
                  ? t("timeline.fallbackSnapshot")
                  : t("timeline.kind", { kind: entry.kind })}
              </strong>
              {entry.amount !== null &&
                ` — ${formatToken(entry.amount, decimals)}`}
              {entry.actor && <span className="mono"> {entry.actor}</span>}
            </p>
            <p className="muted">
              {t("timeline.ledgerTime", { time: entry.ledgerClosedAt })}
              {entry.ledger > 0 && ` · #${entry.ledger}`}
              {entry.txHash && (
                <>
                  {" · "}
                  <a
                    href={explorerTxUrl(entry.txHash)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("timeline.tx")}
                  </a>
                </>
              )}
            </p>
            <p className="muted">
              {t("timeline.totals", {
                withdrawn: formatToken(entry.totalsAfter.withdrawn, decimals),
                claimable: formatToken(entry.totalsAfter.claimable, decimals),
                refundable: formatToken(entry.totalsAfter.refundable, decimals),
              })}
            </p>
          </li>
        ))}
      </ol>
      {paged.pageCount > 1 && (
        <nav aria-label={t("timeline.title")}>
          <button
            type="button"
            disabled={paged.page === 0}
            onClick={() => setPage(paged.page - 1)}
          >
            {t("timeline.previous")}
          </button>
          <span>
            {t("timeline.page", {
              page: paged.page + 1,
              pages: paged.pageCount,
            })}
          </span>
          <button
            type="button"
            disabled={paged.page >= paged.pageCount - 1}
            onClick={() => setPage(paged.page + 1)}
          >
            {t("timeline.next")}
          </button>
        </nav>
      )}
    </section>
  );
}
