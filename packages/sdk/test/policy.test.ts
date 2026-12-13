// Policy tests verify risk controls block before send, are recorded in the trace, and release
// their reserved usage when a send fails.
import { gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { Mortem, type Policy, PolicyViolationError } from "../src/index.js"

const SYSTEM = "11111111111111111111111111111111"
const DEX = "DEXprogram1111111111111111111111111111111"

const transfer = (lamports: bigint): Uint8Array => {
  const data = new Uint8Array(12)
  const view = new DataView(data.buffer)
  view.setUint32(0, 2, true)
  view.setBigUint64(4, lamports, true)
  return data
}

const tx = (programId: string, data = new Uint8Array(0)) => ({
  instructions: [{ data, keys: [{ pubkey: "acct1" }], programId }],
})

interface Captured {
  events: { type: string; status: string; payload: Record<string, unknown> }[]
}

const run = async (
  policy: Policy,
  exercise: (connection: {
    sendTransaction: (tx: unknown) => Promise<string>
    sendRawTransaction: (tx: Uint8Array) => Promise<string>
  }) => Promise<void>,
  sendTransaction: (tx: unknown) => Promise<string> = async () => "sig",
): Promise<Captured["events"]> => {
  const bodies: Buffer[] = []
  const mortem = new Mortem({
    agentId: "agent_01",
    apiKey: "test_api_key",
    fetch: async (_input, init) => {
      if (init?.body instanceof Uint8Array) {
        bodies.push(Buffer.from(init.body))
      }
      return new Response(null, { status: 202 })
    },
    flushIntervalMs: 60_000,
    ingestUrl: "https://ingest.test",
    policy,
  })
  const connection = mortem.wrapConnection({
    rpcEndpoint: "https://devnet.helius-rpc.com",
    sendRawTransaction: async () => "raw_sig",
    sendTransaction,
  })
  const session = await mortem.startSession({ inputSummary: "policy test" })

  await session.run(async () => exercise(connection))
  await mortem.close()

  return bodies.flatMap((body) =>
    (JSON.parse(gunzipSync(body).toString("utf8")) as { items: Captured[] }).items.flatMap(
      (item) => item.events,
    ),
  )
}

describe("Mortem policy", () => {
  it("records programs and lamports on solana_tx events", async () => {
    const events = await run({}, async (c) => {
      await c.sendTransaction(tx(SYSTEM, transfer(5_000n)))
    })
    const sent = events.find((e) => e.type === "solana_tx")

    expect(sent?.payload.programIds).toEqual([SYSTEM])
    expect(sent?.payload.accountKeys).toEqual(["acct1"])
    expect(sent?.payload.lamports).toBe("5000")
  })

  it("blocks programs outside the allow list and records the violation", async () => {
    let sent = false
    const events = await run(
      { allowedPrograms: [SYSTEM] },
      async (c) => {
        await expect(c.sendTransaction(tx(DEX))).rejects.toBeInstanceOf(PolicyViolationError)
        await c.sendTransaction(tx(SYSTEM)).catch(() => {})
      },
      async () => {
        sent = true
        return "sig"
      },
    )

    expect(sent).toBe(true) // only the allowed tx reached the connection
    expect(events.filter((e) => e.type === "solana_tx")).toHaveLength(1)
    const violation = events.find((e) => e.type === "custom" && e.status === "error")
    expect(violation?.payload.name).toBe("policy_violation")
  })

  it("blocks blocked programs and over-limit transfers", async () => {
    await run({ blockedPrograms: [DEX], maxLamportsPerTx: 1_000 }, async (c) => {
      await expect(c.sendTransaction(tx(DEX))).rejects.toMatchObject({ rule: "blocked_programs" })
      await expect(c.sendTransaction(tx(SYSTEM, transfer(1_001n)))).rejects.toMatchObject({
        rule: "max_lamports_per_tx",
      })
      await expect(c.sendTransaction(tx(SYSTEM, transfer(1_000n)))).resolves.toBe("sig")
    })
  })

  it("enforces session limits and releases usage when a send fails", async () => {
    let fail = true
    await run(
      { maxLamportsPerSession: 1_500, maxTxPerSession: 2 },
      async (c) => {
        await expect(c.sendTransaction(tx(SYSTEM, transfer(1_000n)))).rejects.toThrow("rpc down")
        fail = false
        // the failed send was rolled back, so this still fits under the 1_500 cap
        await expect(c.sendTransaction(tx(SYSTEM, transfer(1_000n)))).resolves.toBe("sig")
        await expect(c.sendTransaction(tx(SYSTEM, transfer(1_000n)))).rejects.toMatchObject({
          rule: "max_lamports_per_session",
        })
      },
      async () => {
        if (fail) {
          throw new Error("rpc down")
        }
        return "sig"
      },
    )
  })

  it("rate limits per minute and refuses opaque txs when contents matter", async () => {
    await run({ maxTxPerMinute: 1 }, async (c) => {
      await c.sendRawTransaction(new Uint8Array([1]))
      await expect(c.sendRawTransaction(new Uint8Array([1]))).rejects.toMatchObject({
        rule: "max_tx_per_minute",
      })
    })
    await run({ allowedPrograms: [SYSTEM] }, async (c) => {
      await expect(c.sendRawTransaction(new Uint8Array([1]))).rejects.toMatchObject({
        rule: "unverifiable_tx",
      })
    })
  })
})
