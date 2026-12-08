import { formatEther } from 'viem'

export function shortenAddress(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`
}

export function colorToHex(c: number): string {
  return '#' + c.toString(16).padStart(6, '0').toUpperCase()
}

/** 4 sf keeps token values readable (e.g. "962.0" not "962.06500123").
 *  Thousand-separator commas above 1k so PLS-scale numbers
 *  (6,700 / 13,400 / 100,000) don't run together as a digit blob. */
export function formatCost(wei: bigint): string {
  const ether = formatEther(wei)
  const num = Number(ether)
  if (!Number.isFinite(num)) return ether
  if (num === 0) return '0'
  if (num >= 1000) return num.toLocaleString('en-US', { maximumFractionDigits: 0 })
  if (num >= 1) return num.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (num >= 0.01) return num.toFixed(4)
  return num.toPrecision(2)
}
