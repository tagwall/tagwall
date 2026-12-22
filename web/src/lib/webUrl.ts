/**
 * `value` if it's a plain http(s) address, else undefined, which leaves the
 * link without an href. For links read from the bot's JSON files.
 */
export function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const { protocol } = new URL(value)
    return protocol === 'https:' || protocol === 'http:' ? value : undefined
  } catch {
    return undefined
  }
}
