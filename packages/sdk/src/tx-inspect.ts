// Structural inspection of web3.js transactions without importing web3.js. Handles legacy
// `Transaction` (instructions) and `VersionedTransaction` (message.compiledInstructions).
type Rec = Record<PropertyKey, unknown>

export interface TxInfo {
  accountKeys: string[]
  /** false when the tx is opaque (e.g. raw bytes), so programs and amounts are unknown */
  decoded: boolean
  instructionNames: string[]
  lamports: bigint
  programIds: string[]
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111"
const SYSTEM_TRANSFER = 2

const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object"

export const keyString = (key: unknown): string | undefined => {
  if (typeof key === "string") {
    return key
  }

  if (isRec(key) && typeof key.toBase58 === "function") {
    return String((key.toBase58 as () => unknown).call(key))
  }

  return undefined
}

// ponytail: only System Program transfers are counted as lamports; SPL/swap amounts are not decoded
const transferLamports = (programId: string, data: unknown): bigint => {
  if (programId !== SYSTEM_PROGRAM || !(data instanceof Uint8Array) || data.byteLength < 12) {
    return 0n
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  return view.getUint32(0, true) === SYSTEM_TRANSFER ? view.getBigUint64(4, true) : 0n
}

export const inspectTransaction = (tx: unknown): TxInfo => {
  const info: TxInfo = {
    accountKeys: [],
    decoded: false,
    instructionNames: [],
    lamports: 0n,
    programIds: [],
  }

  if (!isRec(tx)) {
    return info
  }

  const add = (programId: string | undefined, name: string | undefined, data: unknown): void => {
    info.instructionNames.push(name ?? programId ?? `instruction_${info.instructionNames.length}`)

    if (programId !== undefined) {
      info.programIds.push(programId)
      info.lamports += transferLamports(programId, data)
    }
  }

  if (Array.isArray(tx.instructions)) {
    info.decoded = true

    for (const instruction of tx.instructions) {
      const ix = isRec(instruction) ? instruction : {}
      const programId = keyString(ix.programId)
      add(programId, typeof ix.name === "string" ? ix.name : undefined, ix.data)

      for (const meta of Array.isArray(ix.keys) ? ix.keys : []) {
        const key = keyString(isRec(meta) ? meta.pubkey : undefined)
        if (key !== undefined) {
          info.accountKeys.push(key)
        }
      }
    }
  } else if (isRec(tx.message) && Array.isArray(tx.message.compiledInstructions)) {
    info.decoded = true
    const staticKeys = Array.isArray(tx.message.staticAccountKeys)
      ? tx.message.staticAccountKeys.map(keyString)
      : []

    info.accountKeys = staticKeys.filter((key): key is string => key !== undefined)

    for (const instruction of tx.message.compiledInstructions) {
      const ix = isRec(instruction) ? instruction : {}
      const index = typeof ix.programIdIndex === "number" ? ix.programIdIndex : -1
      add(staticKeys[index], undefined, ix.data)
    }
  }

  info.accountKeys = [...new Set(info.accountKeys)]
  info.programIds = [...new Set(info.programIds)]
  return info
}
