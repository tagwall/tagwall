import type { Hex } from 'viem'

/**
 * Waiting for a paint to be decided, one way or the other.
 *
 * A payment that has been sent stays live until the chain says what became of
 * it. A slow block or a dead RPC is not an answer, so nothing here gives up:
 * these only return on a receipt, and call `onSlow` whenever a wait ends
 * without one. Treating a timeout as a failure is what offers people the pay
 * button again while their first payment can still go through.
 */
const WAIT_MS = 120_000
const PAUSE_MS = 5_000

export interface Settled {
  painted: boolean
  /** The transaction that counts: differs from the one sent if it was sped up. */
  hash: Hex | null
}

/** The one method of viem's PublicClient this needs. */
export interface ReceiptClient {
  waitForTransactionReceipt(args: {
    hash: Hex
    timeout: number
    onReplaced: (r: { reason: 'cancelled' | 'replaced' | 'repriced' }) => void
  }): Promise<{ status: 'success' | 'reverted'; transactionHash: Hex }>
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function settleTransaction(
  client: ReceiptClient,
  hash: Hex,
  onSlow: () => void,
  pauseMs = PAUSE_MS,
): Promise<Settled> {
  // Sped up in the wallet is still our paint; cancelled or replaced by another
  // transaction isn't, even though that one's receipt says success.
  let ours = true
  for (;;) {
    try {
      const receipt = await client.waitForTransactionReceipt({
        hash,
        timeout: WAIT_MS,
        onReplaced: (r) => {
          ours = r.reason === 'repriced'
        },
      })
      return { painted: ours && receipt.status === 'success', hash: receipt.transactionHash }
    } catch {
      onSlow()
      await pause(pauseMs)
    }
  }
}

export interface CallsStatus {
  status?: string
  receipts?: readonly { transactionHash: Hex }[]
}

/** The same for a one-signature batch, by the id the wallet gave it. */
export async function settleCalls(
  read: (timeout: number) => Promise<CallsStatus>,
  onSlow: () => void,
  pauseMs = PAUSE_MS,
): Promise<Settled> {
  for (;;) {
    try {
      const { status, receipts } = await read(WAIT_MS)
      if (status === 'success' || status === 'failure') {
        return { painted: status === 'success', hash: receipts?.at(-1)?.transactionHash ?? null }
      }
    } catch {
      /* not an answer */
    }
    onSlow()
    await pause(pauseMs)
  }
}
