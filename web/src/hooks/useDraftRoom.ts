import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * The live side of a shared drawing (GitLab #5): a WebSocket to its room on
 * the Worker (DraftRoom in web/worker/index.js). Brings in the drawing and
 * everyone else's strokes, and sends this visitor's own, batched so a
 * stroke is a few messages a second rather than one per pixel.
 *
 * Pixels travel as flat [x, y, colour, ...], colour -1 for erased.
 */

/** Gap between batches of this visitor's strokes. */
const SEND_EVERY_MS = 150
/** Most pixel changes in one message; the room refuses the rest. */
const MAX_CHANGES_PER_MESSAGE = 1_000
/** A second "somebody painted it" this soon after the last is ignored. */
const PAINTED_EVERY_MS = 10_000
/** Longest wait between reconnect attempts. */
const MAX_RETRY_MS = 30_000

export type RoomStatus =
  /** Opening the socket, or reopening it after a drop. */
  | 'connecting'
  | 'open'
  /** No drawing behind this link (never was, expired or taken down). */
  | 'missing'
  /** Too many people in it right now. */
  | 'full'
  /** Sharing isn't set up on this copy of the site. */
  | 'unavailable'

export interface RoomHandlers {
  /** The whole drawing, on joining and again after any reconnect. */
  onHello: (chainId: number, pixels: number[]) => void
  /** Somebody else's changes, or the server putting one of ours right. */
  onChange: (pixels: number[]) => void
  /** Somebody painted the drawing: the wall under it has changed. */
  onPainted: () => void
}

export function useDraftRoom(id: string | undefined, handlers: RoomHandlers) {
  const [status, setStatus] = useState<RoomStatus>('connecting')
  const [chainId, setChainId] = useState<number | null>(null)
  const [people, setPeople] = useState(0)
  const [me, setMe] = useState<string | null>(null)
  const [lockBy, setLockBy] = useState<string | null>(null)
  /** The room has had enough messages for today: drawing is paused. */
  const [busy, setBusy] = useState(false)

  const handlersRef = useRef(handlers)
  useEffect(() => {
    handlersRef.current = handlers
  })
  const wsRef = useRef<WebSocket | null>(null)
  const queueRef = useRef<number[]>([])
  const timerRef = useRef<number | null>(null)

  const flush = useCallback(() => {
    timerRef.current = null
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN || queueRef.current.length === 0) return
    const q = queueRef.current
    for (let k = 0; k < q.length; k += MAX_CHANGES_PER_MESSAGE * 3) {
      ws.send(JSON.stringify({ t: 'px', p: q.slice(k, k + MAX_CHANGES_PER_MESSAGE * 3) }))
    }
    queueRef.current = []
  }, [])

  /** Queue this visitor's own changes for everyone else. */
  const send = useCallback(
    (pixels: number[]) => {
      queueRef.current.push(...pixels)
      if (timerRef.current === null) timerRef.current = window.setTimeout(flush, SEND_EVERY_MS)
    },
    [flush],
  )

  const sendNow = useCallback((msg: object) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
  }, [])

  /** Hold the drawing still while this visitor pays for it. */
  const lock = useCallback(() => {
    flush()
    sendNow({ t: 'lock' })
  }, [flush, sendNow])
  const unlock = useCallback((painted: boolean) => sendNow({ t: 'unlock', painted }), [sendNow])

  useEffect(() => {
    if (!id) return
    let stopped = false
    let retryMs = 1_000
    let retryTimer: number | null = null
    let everOpened = false
    let lastPainted = 0

    const connect = () => {
      retryTimer = null
      if (stopped) return
      setStatus('connecting')
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${proto}//${window.location.host}/api/room/${encodeURIComponent(id)}`)
      wsRef.current = ws
      let helloed = false
      ws.onmessage = (ev) => {
        let msg: { t?: string; [k: string]: unknown }
        try {
          msg = JSON.parse(String(ev.data))
        } catch {
          return
        }
        switch (msg.t) {
          case 'hello': {
            helloed = true
            everOpened = true
            retryMs = 1_000
            setStatus('open')
            setMe(msg.me as string)
            setPeople(msg.people as number)
            setLockBy((msg.lock as string | null) ?? null)
            setChainId(Number(msg.chain))
            handlersRef.current.onHello(Number(msg.chain), msg.p as number[])
            // Strokes made while the socket was down: put them back on top
            // of the fresh copy and send them on.
            if (queueRef.current.length) {
              handlersRef.current.onChange(queueRef.current.slice())
              flush()
            }
            break
          }
          case 'px':
          case 'fix':
            handlersRef.current.onChange(msg.p as number[])
            break
          case 'people':
            setPeople(msg.n as number)
            break
          case 'lock':
            setLockBy((msg.by as string | null) ?? null)
            break
          case 'painted':
            if (Date.now() - lastPainted > PAINTED_EVERY_MS) {
              lastPainted = Date.now()
              handlersRef.current.onPainted()
            }
            break
          case 'busy':
            setBusy(true)
            break
          case 'full':
            stopped = true
            setStatus('full')
            break
          case 'gone':
            stopped = true
            setStatus('missing')
            break
        }
      }
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null
        if (stopped) return
        if (!helloed && !everOpened) {
          // Never got in: find out whether there's a room at all before
          // trying again.
          void fetch(`/api/room/${encodeURIComponent(id)}`)
            .then((res) => {
              if (res.status === 404) {
                stopped = true
                setStatus('missing')
              } else if (res.status === 503) {
                stopped = true
                setStatus('unavailable')
              } else retry()
            })
            .catch(retry)
          return
        }
        retry()
      }
    }

    const retry = () => {
      if (stopped) return
      setStatus('connecting')
      // A hidden tab waits until it's looked at again.
      if (document.visibilityState === 'hidden') return
      retryTimer = window.setTimeout(connect, retryMs)
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
    }

    const onVisible = () => {
      if (document.visibilityState === 'visible' && !wsRef.current && !stopped && retryTimer === null) connect()
    }
    document.addEventListener('visibilitychange', onVisible)
    connect()
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', onVisible)
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = null
      queueRef.current = []
      wsRef.current?.close()
      wsRef.current = null
      setStatus('connecting')
      setChainId(null)
      setPeople(0)
      setLockBy(null)
      setBusy(false)
    }
  }, [id, flush])

  return {
    status,
    chainId,
    /** Everyone in the room, this visitor included. */
    people,
    /** Somebody else is paying for the drawing right now. */
    lockedByOther: lockBy !== null && lockBy !== me,
    busy,
    send,
    lock,
    unlock,
  }
}
