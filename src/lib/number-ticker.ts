/** First painted value for a count-up: reduced motion skips the ticker instead of flashing its start value. */
export function tickerStartValue(value: number, startValue: number, direction: 'up' | 'down', reducedMotion: boolean): number {
  if (reducedMotion) return value
  return direction === 'down' ? value : startValue
}
