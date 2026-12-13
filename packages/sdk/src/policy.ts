// Policy is the SDK-side guard for risk controls and program allow/deny lists. It is checked before
// a transaction is sent; a violation throws PolicyViolationError so the agent never signs/sends it.
import type { TxInfo } from "./tx-inspect.js"

export interface Policy {
  allowedPrograms?: string[] | undefined
  blockedPrograms?: string[] | undefined
  maxLamportsPerSession?: bigint | number | undefined
  maxLamportsPerTx?: bigint | number | undefined
  maxTxPerMinute?: number | undefined
  maxTxPerSession?: number | undefined
}

export type PolicyRule =
  | "allowed_programs"
  | "blocked_programs"
  | "max_lamports_per_session"
  | "max_lamports_per_tx"
  | "max_tx_per_minute"
  | "max_tx_per_session"
  | "unverifiable_tx"

export class PolicyViolationError extends Error {
  readonly rule: PolicyRule

  constructor(rule: PolicyRule, message: string) {
    super(`Mortem policy blocked transaction: ${message}`)
    this.name = "PolicyViolationError"
    this.rule = rule
  }
}

interface Usage {
  lamports: bigint
  txs: number
}

const MINUTE_MS = 60_000

export class PolicyEngine {
  private readonly policy: Policy
  private recent: number[] = []
  private readonly sessions = new WeakMap<object, Usage>()

  constructor(policy: Policy) {
    this.policy = policy
  }

  /** Throws PolicyViolationError, or reserves usage and returns a rollback for failed sends. */
  check(tx: TxInfo, scope?: object | undefined): () => void {
    const { policy } = this
    const needsContents =
      policy.allowedPrograms !== undefined ||
      policy.blockedPrograms !== undefined ||
      policy.maxLamportsPerTx !== undefined ||
      policy.maxLamportsPerSession !== undefined

    if (needsContents && !tx.decoded) {
      throw new PolicyViolationError(
        "unverifiable_tx",
        "transaction contents cannot be inspected (use sendTransaction, not sendRawTransaction)",
      )
    }

    const blocked = tx.programIds.find((id) => policy.blockedPrograms?.includes(id))
    if (blocked !== undefined) {
      throw new PolicyViolationError("blocked_programs", `program ${blocked} is blocked`)
    }

    const unlisted = tx.programIds.find((id) => !policy.allowedPrograms?.includes(id))
    if (policy.allowedPrograms !== undefined && unlisted !== undefined) {
      throw new PolicyViolationError("allowed_programs", `program ${unlisted} is not allowed`)
    }

    const perTx = toBigInt(policy.maxLamportsPerTx)
    if (perTx !== undefined && tx.lamports > perTx) {
      throw new PolicyViolationError(
        "max_lamports_per_tx",
        `${tx.lamports} lamports exceeds per-tx limit ${perTx}`,
      )
    }

    const now = Date.now()
    this.recent = this.recent.filter((at) => now - at < MINUTE_MS)

    if (policy.maxTxPerMinute !== undefined && this.recent.length >= policy.maxTxPerMinute) {
      throw new PolicyViolationError(
        "max_tx_per_minute",
        `more than ${policy.maxTxPerMinute} transactions in the last minute`,
      )
    }

    const usage = (scope && this.sessions.get(scope)) ?? { lamports: 0n, txs: 0 }

    if (scope !== undefined && policy.maxTxPerSession !== undefined) {
      if (usage.txs >= policy.maxTxPerSession) {
        throw new PolicyViolationError(
          "max_tx_per_session",
          `session already sent ${usage.txs} transactions (limit ${policy.maxTxPerSession})`,
        )
      }
    }

    const perSession = toBigInt(policy.maxLamportsPerSession)
    if (
      scope !== undefined &&
      perSession !== undefined &&
      usage.lamports + tx.lamports > perSession
    ) {
      throw new PolicyViolationError(
        "max_lamports_per_session",
        `session spend would reach ${usage.lamports + tx.lamports} lamports (limit ${perSession})`,
      )
    }

    this.recent.push(now)
    usage.txs += 1
    usage.lamports += tx.lamports
    if (scope !== undefined) {
      this.sessions.set(scope, usage)
    }

    return () => {
      const index = this.recent.indexOf(now)
      if (index !== -1) {
        this.recent.splice(index, 1)
      }
      usage.txs -= 1
      usage.lamports -= tx.lamports
    }
  }
}

const toBigInt = (value: bigint | number | undefined): bigint | undefined =>
  value === undefined ? undefined : typeof value === "bigint" ? value : BigInt(Math.trunc(value))
