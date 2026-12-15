import { expect, type Page } from '@playwright/test'

export async function measureScroll(page: Page, label: string) {
  const stats = await page.evaluate(async () => {
    const scroller = document.querySelector('[data-testid="timeline-scroll"]') as HTMLElement
    const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve))
    const height = scroller.scrollHeight - scroller.clientHeight
    const sample = async (moving: boolean) => {
      const times: number[] = []
      const positions: number[] = []
      for (let run = 0; run < 6; run++) {
        let last = await frame()
        for (let i = 1; i <= 24; i++) {
          if (moving) scroller.scrollTop = Math.round(height * (run % 2 ? i / 24 : 1 - i / 24))
          const now = await frame()
          if (run > 0) times.push(now - last)
          last = now
        }
        positions.push(scroller.scrollTop)
      }
      times.sort((a, b) => a - b)
      const percentile = (p: number) => Number(times[Math.ceil(times.length * p) - 1]!.toFixed(2))
      return {
        frames: times.length,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
        maxFrameMs: percentile(1),
        over50ms: times.filter(t => t > 50).length,
        travelRange: Math.max(...positions) - Math.min(...positions),
      }
    }
    const scroll = await sample(true)
    const idle = await sample(false)
    return {
      scroll, idle, height,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      scrollHeight: scroller.scrollHeight,
      bottomGap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
    }
  })
  const { scroll, idle, ...layout } = stats
  console.log(label, JSON.stringify({ ...scroll, ...layout }))
  console.log('same window at rest', JSON.stringify(idle))
  expect(scroll.frames).toBe(120)
  expect(idle.frames).toBe(120)
  expect(layout.height).toBeGreaterThan(0)
  expect(Math.abs(scroll.travelRange - layout.height)).toBeLessThanOrEqual(1)
  expect(idle.travelRange).toBeLessThanOrEqual(1)
  expect(Math.abs(layout.bottomGap)).toBeLessThanOrEqual(1)
  expect(layout.overflowX).toBe(false)
  expect(layout.scrollHeight).toBeGreaterThan(2000)
}
