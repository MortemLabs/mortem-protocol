// Solana instrumentation proxies Connection-like objects without importing web3.js. It records
// transaction signatures from send calls and starts best-effort confirmation polling in the background.
import type { JsonValue, SolanaTxPayload } from "@mortemlabs/shared"
import { getActiveSession } from "../context.js"
import { type PolicyEngine, PolicyViolationError } from "../policy.js"
import { type TxInfo, inspectTransaction } from "../tx-inspect.js"

type MutableRecord = Record<PropertyKey, unknown>
type UnknownFunction = (...args: unknown[]) => unknown

const PROXIED = Symbol.for("mortem.solana.proxied")
const SEND_METHODS = new Set(["sendRawTransaction", "sendTransaction"])
const CONFIRMATION_ATTEMPTS = 10
const CONFIRMATION_DELAY_MS = 1_000

const isRecord = (value: unknown): value is MutableRecord =>
  value !== null && typeof value === "object"

const toJsonValue = (value: unknown, depth = 0): JsonValue => {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }

  if (typeof value === "bigint") {
    return value.toString()
  }

  if (depth > 8) {
    return "[truncated]"
  }

  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item, depth + 1))
  }

  if (isRecord(value)) {
    const output: Record<string, JsonValue> = {}

    for (const [key, entry] of Object.entries(value)) {
      if (
        typeof entry === "undefined" ||
        typeof entry === "function" ||
        typeof entry === "symbol"
      ) {
        continue
      }

      output[key] = toJsonValue(entry, depth + 1)
    }

    return output
  }

  return String(value)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const stringFromRecord = (record: MutableRecord, key: string): string | undefined => {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

const getRpcUrl = (connection: MutableRecord): string | undefined =>
  stringFromRecord(connection, "rpcEndpoint") ?? stringFromRecord(connection, "_rpcEndpoint")

const getCluster = (rpcUrl: string | undefined): SolanaTxPayload["cluster"] => {
  if (rpcUrl?.includes("mainnet") === true) {
    return "mainnet"
  }

  if (rpcUrl?.includes("localhost") === true || rpcUrl?.includes("127.0.0.1") === true) {
    return "localnet"
  }

  return "devnet"
}

const OPAQUE: TxInfo = {
  accountKeys: [],
  decoded: false,
  instructionNames: [],
  lamports: 0n,
  programIds: [],
}

const buildPayload = (connection: MutableRecord, info: TxInfo): SolanaTxPayload => {
  const rpcUrl = getRpcUrl(connection)

  return {
    accountKeys: info.accountKeys,
    cluster: getCluster(rpcUrl),
    instructionNames: info.instructionNames,
    lamports: info.lamports > 0n ? info.lamports.toString() : undefined,
    programIds: info.programIds,
    rpcUrl,
  }
}

const confirmationStatus = (result: unknown): SolanaTxPayload["confirmationStatus"] | undefined => {
  if (!isRecord(result)) {
    return undefined
  }

  const value = result.value
  const valueRecord = isRecord(value) ? value : result
  const status = stringFromRecord(valueRecord, "confirmationStatus")

  if (status === "processed" || status === "confirmed" || status === "finalized") {
    return status
  }

  return undefined
}

const pollConfirmation = async (
  connection: MutableRecord,
  signature: string,
): Promise<SolanaTxPayload["confirmationStatus"] | undefined> => {
  const confirmTransaction = connection.confirmTransaction

  if (typeof confirmTransaction !== "function") {
    return undefined
  }

  for (let attempt = 0; attempt < CONFIRMATION_ATTEMPTS; attempt += 1) {
    try {
      const result = await (confirmTransaction as UnknownFunction).call(
        connection,
        signature,
        "confirmed",
      )
      const status = confirmationStatus(result)

      if (status === "confirmed" || status === "finalized") {
        return status
      }
    } catch {
      return undefined
    }

    await sleep(CONFIRMATION_DELAY_MS)
  }

  return undefined
}

export const wrapSolanaConnection = <T extends object>(
  connection: T,
  policy?: PolicyEngine | undefined,
): T => {
  if (!isRecord(connection) || connection[PROXIED] === true) {
    return connection
  }

  const connectionRecord = connection as MutableRecord

  const proxy = new Proxy(connection, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)

      if (
        typeof property !== "string" ||
        !SEND_METHODS.has(property) ||
        typeof value !== "function"
      ) {
        return value
      }

      return function patchedSolanaSend(this: unknown, ...args: unknown[]) {
        const session = getActiveSession()
        const info = property === "sendTransaction" ? inspectTransaction(args[0]) : OPAQUE
        const payload = buildPayload(connectionRecord, info)
        let rollback = (): void => {}

        if (policy !== undefined) {
          try {
            rollback = policy.check(info, session)
          } catch (error) {
            if (error instanceof PolicyViolationError) {
              session
                ?.beginEvent("custom", {
                  name: "policy_violation",
                  data: {
                    rule: error.rule,
                    ...(toJsonValue(payload) as Record<string, JsonValue>),
                  },
                })
                .fail(error)
            }
            // send methods are async on a real Connection, so reject rather than throw
            return Promise.reject(error)
          }
        }

        if (session === undefined) {
          try {
            const result = (value as UnknownFunction).apply(this, args)
            if (result instanceof Promise) {
              result.catch(rollback)
            }
            return result
          } catch (error) {
            rollback()
            throw error
          }
        }

        const event = session.beginEvent("solana_tx", toJsonValue(payload))

        const succeed = (result: unknown): void => {
          const signature = typeof result === "string" ? result : undefined
          event.complete({ payload: toJsonValue({ ...payload, signature }) })

          if (signature !== undefined) {
            void pollConfirmation(connectionRecord, signature).then((confirmationStatus) => {
              if (confirmationStatus !== undefined) {
                session
                  .beginEvent("custom", {
                    name: "tx_confirmation",
                    data: { confirmationStatus, signature },
                  })
                  .complete()
              }
            })
          }
        }

        try {
          const result = (value as UnknownFunction).apply(this, args)

          if (result instanceof Promise) {
            return result
              .then((signature) => {
                succeed(signature)
                return signature
              })
              .catch((error: unknown) => {
                rollback()
                event.fail(error)
                throw error
              })
          }

          succeed(result)
          return result
        } catch (error) {
          rollback()
          event.fail(error)
          throw error
        }
      }
    },
  })

  connectionRecord[PROXIED] = true
  return proxy
}
