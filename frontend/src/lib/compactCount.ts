/** 0.5.8 (Block 7): compact counters of the reaction row: 86, 999, 1.1K, 2.4K, 12K, 1.2M. */
export function compactCount(value: number | null | undefined): string {
  const n = Math.max(0, Math.floor(Number(value) || 0))
  if (n < 1000) return String(n)
  const units: [number, string][] = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size
      const text = v >= 10 ? String(Math.floor(v)) : (Math.floor(v * 10) / 10).toFixed(1).replace(/\.0$/, '')
      return text + unit
    }
  }
  return String(n)
}
