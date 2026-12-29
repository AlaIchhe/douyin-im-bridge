/** Dynamic templates include mutually exclusive button states, not just the current one. */
export function formatDynamicCard(content: string, outgoing = false): string | null {
  if (!content.includes('im_dynamic_patch') && !content.includes('110430')) return null
  let card: Record<string, unknown>
  try {
    card = JSON.parse(content)
  } catch {
    return null
  }
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null
  const type = card.aweType ?? card.awe_type
  if (type === 110430 || type === '110430') {
    return outgoing ? '🔥 已发出合养精灵邀请' : '🔥 合养精灵邀请\n好友邀请你一起孵化小火人。请到抖音私信查看并处理。'
  }
  if (!card.im_dynamic_patch) return null
  const fields = outgoing
    ? [card.description, card.push_detail]
    : [card.receiver_description, card.receiver_push_detail, card.description, card.push_detail]
  for (const field of fields) {
    if (typeof field !== 'string') continue
    const summary = field.trim()
    if (!summary || summary.length > 200 || summary.startsWith('{')) continue
    if (summary.startsWith('[')) {
      try {
        if (Array.isArray(JSON.parse(summary))) continue
      } catch {
        // Labels such as [分享视频] are not JSON arrays.
      }
    }
    return `[抖音卡片] ${summary}`
  }
  return '[抖音卡片] 请在抖音私信中查看'
}
