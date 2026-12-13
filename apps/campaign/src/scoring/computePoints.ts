/**
 * src/scoring/computePoints.ts
 *
 * The scoring engine. Reads on-chain activity from the indexer (via
 * @aeternum/db), runs it through the anti-gaming checks, and writes
 * awarded points to campaign's own ledger. Designed to be re-run safely —
 * every write goes through insertLedgerEntries' onConflictDoNothing, so
 * running this twice over the same window awards nothing twice.
 *
 * Called by src/jobs/nightlyScoring.ts. Not a long-running process itself.
 *
 * MULTI-CHAIN UPDATE: both scoring passes now take an explicit chainId and
 * thread it through every indexer read and anti-gaming check — see
 * indexerReads/queries.ts. Call sites (jobs/nightlyScoring.ts) pass
 * CHAIN_IDS.SEPOLIA / CHAIN_IDS.MAINNET from @aeternum/config.
 */

import type { DbClient } from "@aeternum/db";
import type { CampaignDbClient } from "../db/client.js";
import { insertLedgerEntries, type NewLedgerEntry } from "../db/queries.js";
import { getTransactionsByType } from "../indexerReads/queries.js";
import { underDailyRateLimit, clearedMinHold, passesFundingSourceCheck } from "./antiGaming.js";
import { PHASE_WEIGHTS, SEPOLIA_ACTION_POINTS, MAINNET_ACTION_POINTS, depositSizeMultiplier } from "./weights.js";
import { campaignEnv } from "../env.js";
import { logger } from "../logger.js";

/**
 * Sepolia-phase scoring. Awards:
 *  - REGISTERED          — flat points per registration event
 *  - CORE_RECOVERY_CYCLE — a completed RecoveryExecuted (the full
 *                           register → deposit → wait → recover loop)
 *  - EDGE_CASE_REPRODUCTION — the three-attempt failure cycle (a vault the
 *                           contract abandoned after MAX_RECOVERY_ATTEMPTS
 *                           consecutive failed recoveries; once per wallet),
 *                           and a RecoveryCancelled with a zero refund amount
 *                           (cancel-on-zero-balance)
 *
 * "Re-registration after abandonment" and other multi-event edge cases
 * from the testnet doc are intentionally not scored here yet — they need
 * a wider event-correlation window than a single incremental pass gives
 * cleanly. Flagged rather than faked.
 */
export async function runSepoliaScoring(
  indexerDb: DbClient,
  campaignDb: CampaignDbClient,
  chainId: number,
  sinceUnixSeconds: bigint,
): Promise<{ awarded: number }> {
  const entries: NewLedgerEntry[] = [];

  const registered = await getTransactionsByType(indexerDb, chainId, "REGISTERED", sinceUnixSeconds);
  for (const tx of registered) {
    entries.push({
      wallet: tx.wallet,
      phase: "sepolia",
      actionType: "REGISTERED",
      basePoints: SEPOLIA_ACTION_POINTS.REGISTERED,
      weight: PHASE_WEIGHTS.sepolia,
      reference: tx.id,
    });
  }

  const recovered = await getTransactionsByType(indexerDb, chainId, "RECOVERY_EXECUTED", sinceUnixSeconds);
  for (const tx of recovered) {
    entries.push({
      wallet: tx.wallet,
      phase: "sepolia",
      actionType: "CORE_RECOVERY_CYCLE",
      basePoints: SEPOLIA_ACTION_POINTS.CORE_RECOVERY_CYCLE,
      weight: PHASE_WEIGHTS.sepolia,
      reference: tx.id,
    });
  }

  const cancelled = await getTransactionsByType(indexerDb, chainId, "RECOVERY_CANCELLED", sinceUnixSeconds);
  for (const tx of cancelled) {
    if (tx.amount !== null && tx.amount !== 0n) continue; // only the zero-balance edge case counts here
    entries.push({
      wallet: tx.wallet,
      phase: "sepolia",
      actionType: "EDGE_CASE_REPRODUCTION",
      basePoints: SEPOLIA_ACTION_POINTS.EDGE_CASE_REPRODUCTION,
      weight: PHASE_WEIGHTS.sepolia,
      reference: tx.id,
    });
  }

  // Three-attempt failure cycle: award once per wallet, when the contract
  // abandons the vault. The attempt that reaches MAX_RECOVERY_ATTEMPTS emits
  // RecoveryAbandoned, not RecoveryFailed, so a full cycle is
  // (MAX_RECOVERY_ATTEMPTS - 1) RecoveryFailed events followed by one
  // RecoveryAbandoned. Counting RecoveryFailed events would never match a
  // clean cycle, and would match failures separated by owner activity, which
  // resets the contract's attempt counter without abandoning the vault.
  const abandoned = await getTransactionsByType(indexerDb, chainId, "RECOVERY_ABANDONED", sinceUnixSeconds);
  const abandonedWallets = new Set<string>();
  for (const tx of abandoned) {
    const key = tx.wallet.toLowerCase();
    if (abandonedWallets.has(key)) continue; // once per wallet
    abandonedWallets.add(key);
    entries.push({
      wallet: tx.wallet,
      phase: "sepolia",
      actionType: "EDGE_CASE_REPRODUCTION",
      basePoints: SEPOLIA_ACTION_POINTS.EDGE_CASE_REPRODUCTION,
      weight: PHASE_WEIGHTS.sepolia,
      reference: `${key}-three-attempt-cycle`,
    });
  }

  const filtered: NewLedgerEntry[] = [];
  for (const entry of entries) {
    if (!(await underDailyRateLimit(campaignDb, entry.wallet))) continue;
    if (!(await passesFundingSourceCheck(entry.wallet))) continue;
    filtered.push(entry);
  }

  const inserted = await insertLedgerEntries(campaignDb, filtered);
  logger.info("Sepolia scoring pass complete", { candidates: entries.length, awarded: inserted.length });
  return { awarded: inserted.length };
}

/**
 * Mainnet-phase registration + deposit scoring. Awards points on a
 * wallet's first qualifying DEPOSIT since sinceUnixSeconds, gated by the
 * dust threshold (deposits at or below it earn nothing) and the min-hold
 * check (a deposit withdrawn again quickly earns nothing).
 */
export async function runMainnetRegistrationScoring(
  indexerDb: DbClient,
  campaignDb: CampaignDbClient,
  chainId: number,
  sinceUnixSeconds: bigint,
): Promise<{ awarded: number }> {
  const deposits = await getTransactionsByType(indexerDb, chainId, "DEPOSIT", sinceUnixSeconds);
  const entries: NewLedgerEntry[] = [];

  for (const tx of deposits) {
    const amount = tx.amount ?? 0n;
    if (amount < campaignEnv.CAMPAIGN_DEPOSIT_DUST_THRESHOLD_WEI) continue;

    if (!(await clearedMinHold(indexerDb, chainId, tx.wallet, tx.timestamp))) continue;
    if (!(await underDailyRateLimit(campaignDb, tx.wallet))) continue;
    if (!(await passesFundingSourceCheck(tx.wallet))) continue;

    const multiplier = depositSizeMultiplier(amount);
    entries.push({
      wallet: tx.wallet,
      phase: "mainnet",
      actionType: "REGISTER_DEPOSIT",
      basePoints: Math.round(MAINNET_ACTION_POINTS.REGISTER_DEPOSIT_BASE * multiplier),
      weight: PHASE_WEIGHTS.mainnet,
      reference: tx.id,
    });
  }

  const inserted = await insertLedgerEntries(campaignDb, entries);
  logger.info("Mainnet registration scoring pass complete", { candidates: entries.length, awarded: inserted.length });
  return { awarded: inserted.length };
}
