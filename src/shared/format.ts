export function formatUsdEstimate(usd: number): string {
  if (usd <= 0) return '$0.000'
  if (usd < 0.001) return `$${usd.toFixed(5)}`
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(3)}`
}
