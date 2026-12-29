import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AliasRow,
  MessageLinkRow,
  MutedPeerRow,
  PeerInfo,
  SparkScheduleRow,
  TopicReverseRow,
  TopicRow,
} from '../types.js'

export class BridgeStore {
  readonly db: DatabaseSync

  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.#init()
  }

  #init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seen_messages (
        id TEXT PRIMARY KEY,
        direction TEXT NOT NULL,
        conversation_id TEXT,
        ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS message_map (
        adapter TEXT NOT NULL,
        external_msg_id TEXT NOT NULL,
        douyin_uid TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        PRIMARY KEY (adapter, external_msg_id)
      );
      CREATE TABLE IF NOT EXISTS topic_map (
        adapter TEXT NOT NULL,
        douyin_uid TEXT NOT NULL,
        external_topic_id TEXT NOT NULL,
        nickname TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (adapter, douyin_uid)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_topic_reverse
        ON topic_map(adapter, external_topic_id);
      CREATE TABLE IF NOT EXISTS peers (
        uid TEXT PRIMARY KEY,
        nickname TEXT,
        conversation_id TEXT,
        conversation_short_id TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS spark_schedule (
        day TEXT PRIMARY KEY,
        run_at INTEGER NOT NULL,
        done INTEGER DEFAULT 0,
        summary TEXT
      );
      CREATE TABLE IF NOT EXISTS aliases (
        alias TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS muted_peers (
        uid TEXT PRIMARY KEY,
        muted_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `)
  }

  markSeen(id: string, direction = 'in', conversationId: string | null = null, ts = Date.now()): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO seen_messages(id, direction, conversation_id, ts) VALUES(?,?,?,?)')
      .run(String(id), direction, conversationId, ts)
    return Number(res.changes) > 0
  }

  isSeen(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM seen_messages WHERE id=?').get(String(id)))
  }

  pruneOld(maxAgeMs = 30 * 86400 * 1000, now = Date.now()): void {
    const cutoff = now - maxAgeMs
    this.db.prepare('DELETE FROM seen_messages WHERE ts < ?').run(cutoff)
    this.db.prepare('DELETE FROM message_map WHERE ts < ?').run(cutoff)
  }

  saveMessageLink(
    adapter: string,
    externalMsgId: string,
    douyinUid: string,
    conversationId: string,
    ts = Date.now(),
  ): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO message_map(adapter, external_msg_id, douyin_uid, conversation_id, ts) VALUES(?,?,?,?,?)',
      )
      .run(String(adapter), String(externalMsgId), String(douyinUid), String(conversationId), ts)
  }

  lookupMessageLink(adapter: string, externalMsgId: string): MessageLinkRow | null {
    const row = this.db
      .prepare(
        'SELECT douyin_uid AS uid, conversation_id AS conversationId FROM message_map WHERE adapter=? AND external_msg_id=?',
      )
      .get(String(adapter), String(externalMsgId)) as unknown as MessageLinkRow | undefined
    return row ? { ...row } : null
  }

  saveTopic(adapter: string, douyinUid: string, externalTopicId: string, nickname = '', ts = Date.now()): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO topic_map(adapter, douyin_uid, external_topic_id, nickname, updated_at) VALUES(?,?,?,?,?)',
      )
      .run(String(adapter), String(douyinUid), String(externalTopicId), String(nickname || ''), ts)
  }

  getTopicByUid(adapter: string, douyinUid: string): TopicRow | null {
    const row = this.db
      .prepare('SELECT external_topic_id AS topicId, nickname FROM topic_map WHERE adapter=? AND douyin_uid=?')
      .get(String(adapter), String(douyinUid)) as unknown as TopicRow | undefined
    return row ? { ...row } : null
  }

  getUidByTopic(adapter: string, externalTopicId: string): TopicReverseRow | null {
    const row = this.db
      .prepare('SELECT douyin_uid AS uid, nickname FROM topic_map WHERE adapter=? AND external_topic_id=?')
      .get(String(adapter), String(externalTopicId)) as unknown as TopicReverseRow | undefined
    return row ? { ...row } : null
  }

  upsertPeer(
    { uid, nickname = '', conversationId = '', conversationShortId = '' }: Partial<PeerInfo> & { uid: string },
    ts = Date.now(),
  ): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO peers(uid, nickname, conversation_id, conversation_short_id, updated_at) VALUES(?,?,?,?,?)',
      )
      .run(String(uid), String(nickname || ''), String(conversationId || ''), String(conversationShortId || ''), ts)
  }

  listPeers(): PeerInfo[] {
    const rows = this.db
      .prepare(
        'SELECT uid, nickname, conversation_id AS conversationId, conversation_short_id AS conversationShortId FROM peers ORDER BY updated_at DESC',
      )
      .all() as unknown as PeerInfo[]
    return rows.map((r) => ({ ...r }))
  }

  findPeer(query: string): PeerInfo | null {
    const q = String(query || '').trim()
    if (!q) return null
    const aliasedUid = this.resolveAlias(q)
    if (aliasedUid) {
      const byAlias = this.db
        .prepare(
          'SELECT uid, nickname, conversation_id AS conversationId, conversation_short_id AS conversationShortId FROM peers WHERE uid=?',
        )
        .get(aliasedUid) as unknown as PeerInfo | undefined
      if (byAlias) return { ...byAlias }
    }
    const byUid = this.db
      .prepare(
        'SELECT uid, nickname, conversation_id AS conversationId, conversation_short_id AS conversationShortId FROM peers WHERE uid=? OR conversation_id=?',
      )
      .get(q, q) as unknown as PeerInfo | undefined
    if (byUid) return { ...byUid }
    const byName = this.db
      .prepare(
        'SELECT uid, nickname, conversation_id AS conversationId, conversation_short_id AS conversationShortId FROM peers WHERE nickname=?',
      )
      .all(q) as unknown as PeerInfo[]
    const single = byName.length === 1 ? byName[0] : undefined
    return single ? { ...single } : null
  }

  setAlias(alias: string, uid: string, ts = Date.now()): { alias: string; uid: string } {
    const clean = String(alias || '').trim()
    if (!clean || /\s/.test(clean)) throw new Error('alias must be a non-empty single token without whitespace')
    this.db.prepare('INSERT OR REPLACE INTO aliases(alias, uid, updated_at) VALUES(?,?,?)').run(clean, String(uid), ts)
    return { alias: clean, uid: String(uid) }
  }

  removeAlias(alias: string): boolean {
    const res = this.db.prepare('DELETE FROM aliases WHERE alias=?').run(String(alias || '').trim())
    return Number(res.changes) > 0
  }

  resolveAlias(alias: string): string | null {
    const row = this.db.prepare('SELECT uid FROM aliases WHERE alias=?').get(String(alias || '').trim()) as unknown as
      | { uid: string }
      | undefined
    return row ? row.uid : null
  }

  listAliases(): AliasRow[] {
    const rows = this.db
      .prepare('SELECT alias, uid, updated_at AS updatedAt FROM aliases ORDER BY alias ASC')
      .all() as unknown as AliasRow[]
    return rows.map((r) => ({ ...r }))
  }

  getAliasesForUid(uid: string): string[] {
    const rows = this.db
      .prepare('SELECT alias FROM aliases WHERE uid=? ORDER BY alias ASC')
      .all(String(uid)) as unknown as {
      alias: string
    }[]
    return rows.map((r) => r.alias)
  }

  mutePeer(uid: string, ts = Date.now()): void {
    this.db.prepare('INSERT OR REPLACE INTO muted_peers(uid, muted_at) VALUES(?,?)').run(String(uid), ts)
  }

  unmutePeer(uid: string): boolean {
    const res = this.db.prepare('DELETE FROM muted_peers WHERE uid=?').run(String(uid))
    return Number(res.changes) > 0
  }

  isPeerMuted(uid: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM muted_peers WHERE uid=?').get(String(uid)))
  }

  listMutedPeers(): MutedPeerRow[] {
    const rows = this.db
      .prepare('SELECT uid, muted_at AS mutedAt FROM muted_peers ORDER BY muted_at DESC')
      .all() as unknown as MutedPeerRow[]
    return rows.map((r) => ({ ...r }))
  }

  getSparkSchedule(dayStr: string): SparkScheduleRow | null {
    const row = this.db
      .prepare('SELECT day, run_at AS runAt, done, summary FROM spark_schedule WHERE day=?')
      .get(dayStr) as unknown as SparkScheduleRow | undefined
    return row ? { ...row } : null
  }

  saveSparkSchedule(dayStr: string, runAt: number): SparkScheduleRow {
    this.db
      .prepare('INSERT OR IGNORE INTO spark_schedule(day, run_at, done, summary) VALUES(?,?,0,NULL)')
      .run(dayStr, runAt)
    return this.getSparkSchedule(dayStr)!
  }

  updateSparkScheduleRunAt(dayStr: string, runAt: number): SparkScheduleRow {
    const existing = this.getSparkSchedule(dayStr)
    if (!existing) {
      return this.saveSparkSchedule(dayStr, runAt)
    }
    if (existing.done) {
      throw new Error('today spark schedule already completed')
    }
    this.db.prepare('UPDATE spark_schedule SET run_at=? WHERE day=? AND done=0').run(runAt, dayStr)
    return this.getSparkSchedule(dayStr)!
  }

  completeSparkSchedule(dayStr: string, summary: unknown): void {
    this.db
      .prepare('UPDATE spark_schedule SET done=1, summary=? WHERE day=?')
      .run(typeof summary === 'string' ? summary : JSON.stringify(summary), dayStr)
  }

  listRecentSparkSchedules(limit = 7): SparkScheduleRow[] {
    const rows = this.db
      .prepare('SELECT day, run_at AS runAt, done, summary FROM spark_schedule ORDER BY day DESC LIMIT ?')
      .all(limit) as unknown as SparkScheduleRow[]
    return rows.map((r) => ({ ...r }))
  }

  getKv(key: string, fallback: string | null = null): string | null {
    const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(String(key)) as unknown as
      | { value: string }
      | undefined
    return row ? row.value : fallback
  }

  setKv(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO kv(key, value) VALUES(?,?)').run(String(key), String(value))
  }

  deleteKv(key: string): boolean {
    const res = this.db.prepare('DELETE FROM kv WHERE key=?').run(String(key))
    return Number(res.changes) > 0
  }

  close(): void {
    this.db.close()
  }
}
