/** 문서 응답의 Server-Timing 항목 하나. 없거나 읽을 수 없으면 null */
export function serverTiming(name: string): string | null {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    const entries = nav && nav.serverTiming
    if (!entries) return null
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry && entry.name === name) return entry.description || null
    }
  } catch {
    // Server-Timing을 지원하지 않는 브라우저
  }
  return null
}
