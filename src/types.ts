export interface ConversationAddress {
  conversationId: string
  conversationShortId: string
  conversationType: 1 | 2
}

export interface PeerInfo {
  uid: string
  nickname: string
  conversationId: string
  conversationShortId: string
  address?: ConversationAddress | null
}

export interface ShareCardInfo {
  comment?: { id: string; imageUrls: string[] }
  itemId: string
  title: string
  link: string
  messageType?: number
}

export interface DownloadedShareMediaFile {
  kind: 'video' | 'image' | 'file'
  path: string
  size: number
  mime?: string
  width?: number
  height?: number
}

export interface DownloadedShareMedia {
  itemId: string
  kind: 'video' | 'images'
  title?: string
  files: DownloadedShareMediaFile[]
}

export interface InboundEvent {
  msgId: string
  ownerUid: string
  senderUid: string
  senderName: string
  conversationId: string
  conversationType?: number
  text: string
  videoUrl?: string | null
  shareCard?: ShareCardInfo | null
  messageType?: number
  rawContent?: string
  timestamp?: number
}

export interface OutboundMedia {
  kind: 'image' | 'video' | 'file'
  /** Validated image or file bytes */
  buffer?: Buffer
  mimeType?: string
  fileName?: string
  /** Local temporary or cached MP4 path (for kind === 'video') */
  filePath?: string
  /** Remove filePath in finally after upload completes */
  cleanup?: boolean
}

export interface OutboundRequest {
  qqFile?: { url: string; name?: string }
  qqImageUrl?: string
  qqVideoUrl?: string
  media?: OutboundMedia
  uid?: string
  conversationId?: string
  query?: string
  text: string
  dryRun?: boolean
  verifyDelivery?: boolean
  source?: string
}

export interface OutboundResult {
  ok: boolean
  uid: string
  nickname: string
  conversationId: string
  serverMessageId: string | null
  dryRun?: boolean
  mediaKind?: 'video' | 'image' | 'file'
  mediaTitle?: string
}

export interface SystemAlert {
  level: 'info' | 'warn' | 'error'
  code: string
  message: string
  ts: number
}

export interface CdpHealth {
  reachable: boolean
  loggedIn: boolean
  webConversations?: number
  error?: string | null
}

export interface GatewayHealth {
  ownerUid: string
  sdkConnected: boolean
  friendsCount: number
  queueDepth: number
  cdp: CdpHealth
}

export interface HistoryMessage {
  msgType?: number
  msgId?: string
  senderUid: string
  content?: string
  createTime: number
}

export interface SparkFriendConfig {
  uid: string
  message: string
}

export interface SparkScheduleRow {
  day: string
  runAt: number
  done: number
  summary: string | null
}

export interface MessageLinkRow {
  uid: string
  conversationId: string
}

export interface TopicRow {
  topicId: string
  nickname: string
}

export interface TopicReverseRow {
  uid: string
  nickname: string
}

export interface AliasRow {
  alias: string
  uid: string
  updatedAt: number
}

export interface MutedPeerRow {
  uid: string
  mutedAt: number
}

export interface GatewayLike {
  ownerUid: string
  listFriends(): PeerInfo[]
  refreshFriends?(): Promise<PeerInfo[]>
  resolveTarget?(target: { uid?: string; conversationId?: string; query?: string }): PeerInfo | null
  formatPeerLabel?(uid: string): string
  downloadShareMedia?(itemId: string): Promise<DownloadedShareMedia | null>
  getChatHistory(
    target: string | { uid?: string; conversationId?: string; query?: string },
    count?: number,
  ): Promise<HistoryMessage[]>
  getHealth(): Promise<GatewayHealth>
}

export type FetchLike = typeof fetch
export type Logger = (message: string) => void
