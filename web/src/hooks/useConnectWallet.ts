import { useConnect, useDisconnect } from 'wagmi'

/**
 * Connect the visitor's browser wallet. One button for every wallet: wagmi
 * may surface several connectors (injected plus EIP-6963-discovered ones),
 * so take the first and let the wallet's own dialog do the rest.
 */
export function useConnectWallet() {
  const { connectAsync, connectors, error, isPending } = useConnect()
  const { disconnectAsync } = useDisconnect()

  // Wagmi v3.x has a known race: after `disconnect()` the connector's
  // internal state can stay "connected" even though the React state
  // says disconnected. The next `connect()` then throws "Connector
  // already connected" and the Connect button looks frozen. Detect
  // that error, force the connector to reset via `disconnectAsync`,
  // then retry the connect once. Real errors (UserRejected, no
  // provider, chain mismatch) still surface through `error`.
  const connect = async () => {
    const c = connectors[0]
    if (!c) return
    try {
      await connectAsync({ connector: c })
    } catch (err) {
      const msg = (err as { message?: string })?.message ?? ''
      if (/already connected/i.test(msg)) {
        try {
          await disconnectAsync()
        } catch {
          /* swallow: best-effort reset */
        }
        // Tiny gate so the connector's onDisconnect listener fires
        // before we re-request. 50ms is empirical; longer made the
        // UI feel laggy, shorter raced the same error again.
        await new Promise((r) => setTimeout(r, 50))
        try {
          await connectAsync({ connector: c })
        } catch {
          /* second failure: let wagmi's error state handle it */
        }
      }
    }
  }

  // Suppress noisy non-fatal connect errors that confuse users:
  //   - "already pending"   → wallet_requestPermissions race when the
  //                            user double-clicks Connect before
  //                            MetaMask's popup mounts. Original request
  //                            still resolves.
  //   - "already connected" → the race above, already handled (or the
  //                            user is mid-flow on the retry).
  const visibleError =
    error && !/already pending|already connected/i.test(error.message) ? error : null

  return { connect, canConnect: connectors.length > 0, isPending, error: visibleError }
}

/** A connect failure in words for the paint panel. Null when the visitor
 *  simply closed the wallet's dialog: they know, and nothing is wrong. */
export function connectErrorText(error: Error | null): string | null {
  if (!error) return null
  if (/rejected|denied/i.test(error.message)) return null
  if (error.name === 'ProviderNotFoundError' || /provider not found/i.test(error.message))
    return "No wallet found in this browser. Install MetaMask, or on a phone open this page in your wallet app's own browser."
  return "Couldn't reach your wallet. Unlock it and try again."
}
