import { expect, type Page } from '@playwright/test'

export async function measureScroll(page: Page, label: string) {
  const perfStats = await page.evaluate(async () => {
    const scroller = document.querySelector('[data-testid="timeline-scroll"]') as HTMLElement
    const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve))
    const samples = []
    const height = scroller.scrollHeight - scroller.clientHeight
    for (let run = 0; run < 6; run++) {
      const times: number[] = []
      let last = await frame()
      for (let i = 1; i <= 24; i++) {
        scroller.scrollTop = Math.round(height * (run % 2 ? i / 24 : 1 - i / 24))
        const now = await frame()
        times.push(now - last)
        last = now
      }
      if (run > 0) samples.push(times)
    }
    const sorted = samples.flat().sort((a, b) => a - b)
    const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(2))
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      frames: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxFrameMs: percentile(1),
      over50ms: sorted.filter(t => t > 50).length,
      scrollHeight: scroller.scrollHeight,
      bottomGap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
    }
  })
  console.log(label, JSON.stringify(perfStats))
  expect(perfStats.frames).toBe(120)
  expect(Math.abs(perfStats.bottomGap)).toBeLessThanOrEqual(1)
  expect(perfStats.overflowX).toBe(false)
  expect(perfStats.scrollHeight).toBeGreaterThan(2000)
}
