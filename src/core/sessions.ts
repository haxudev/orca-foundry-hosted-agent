import { randomUUID } from 'node:crypto'
import { DEFAULT_IDLE_TIMEOUT_SECONDS } from './config.ts'
import type { ResolvedTransport } from './discovery.ts'

export interface SessionRecord {
  sessionKey: string
  agentName: string
  foundrySessionId: string
  acpSessionId?: string
  protocol: Exclude<ResolvedTransport, 'unsupported'>
  createdAt: number
  lastUsedAt: number
  idleTimeoutSeconds: number
  turnCount?: number
}

export interface SessionStorageAdapter {
  load(): Promise<Record<string, SessionRecord>>
  save(records: Record<string, SessionRecord>): Promise<void>
}

export class MemorySessionStorage implements SessionStorageAdapter {
  private data: Record<string, SessionRecord> = {}

  async load(): Promise<Record<string, SessionRecord>> {
    return { ...this.data }
  }

  async save(records: Record<string, SessionRecord>): Promise<void> {
    this.data = { ...records }
  }
}

export class SessionManager {
  private readonly storage: SessionStorageAdapter
  private readonly now: () => number
  private readonly safetyMarginMs: number

  constructor(
    storage: SessionStorageAdapter = new MemorySessionStorage(),
    options: { now?: () => number; safetyMarginMs?: number } = {}
  ) {
    this.storage = storage
    this.now = options.now ?? (() => Date.now())
    this.safetyMarginMs = options.safetyMarginMs ?? 30_000
  }

  isExpired(record: SessionRecord): boolean {
    const ttlMs = Math.max(60_000, record.idleTimeoutSeconds * 1000 - this.safetyMarginMs)
    return this.now() - record.lastUsedAt >= ttlMs
  }

  async list(): Promise<SessionRecord[]> {
    const map = await this.storage.load()
    return Object.values(map).sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  }

  async get(sessionKey: string): Promise<SessionRecord | null> {
    const map = await this.storage.load()
    return map[sessionKey] ?? null
  }

  async getOrCreate(params: {
    sessionKey: string
    agentName: string
    protocol: Exclude<ResolvedTransport, 'unsupported'>
    idleTimeoutSeconds?: number
    forceNew?: boolean
  }): Promise<{ record: SessionRecord; rotated: boolean; reason?: 'new' | 'expired' | 'agent-changed' | 'forced' }> {
    const map = await this.storage.load()
    const existing = map[params.sessionKey]
    const now = this.now()

    if (
      existing &&
      !params.forceNew &&
      existing.agentName === params.agentName &&
      existing.protocol === params.protocol &&
      !this.isExpired(existing)
    ) {
      const updated: SessionRecord = { ...existing, lastUsedAt: now }
      map[params.sessionKey] = updated
      await this.storage.save(map)
      return { record: updated, rotated: false }
    }

    const reason: 'new' | 'expired' | 'agent-changed' | 'forced' = !existing
      ? 'new'
      : params.forceNew
        ? 'forced'
        : existing.agentName !== params.agentName || existing.protocol !== params.protocol
          ? 'agent-changed'
          : 'expired'

    const fresh: SessionRecord = {
      sessionKey: params.sessionKey,
      agentName: params.agentName,
      foundrySessionId: randomUUID(),
      protocol: params.protocol,
      createdAt: now,
      lastUsedAt: now,
      idleTimeoutSeconds: params.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
      turnCount: 0
    }
    map[params.sessionKey] = fresh
    await this.storage.save(map)
    return { record: fresh, rotated: true, reason }
  }

  async updateAcpSessionId(sessionKey: string, acpSessionId: string): Promise<SessionRecord | null> {
    const map = await this.storage.load()
    const existing = map[sessionKey]
    if (!existing) return null
    const updated: SessionRecord = {
      ...existing,
      acpSessionId,
      lastUsedAt: this.now()
    }
    map[sessionKey] = updated
    await this.storage.save(map)
    return updated
  }

  async touch(sessionKey: string, acpSessionId?: string): Promise<void> {
    const map = await this.storage.load()
    const existing = map[sessionKey]
    if (!existing) return
    map[sessionKey] = {
      ...existing,
      ...(acpSessionId ? { acpSessionId } : {}),
      lastUsedAt: this.now(),
      turnCount: (existing.turnCount ?? 0) + 1
    }
    await this.storage.save(map)
  }

  async reset(sessionKey: string): Promise<boolean> {
    const map = await this.storage.load()
    if (!(sessionKey in map)) return false
    delete map[sessionKey]
    await this.storage.save(map)
    return true
  }

  async resetAll(): Promise<number> {
    const map = await this.storage.load()
    const count = Object.keys(map).length
    if (count > 0) {
      await this.storage.save({})
    }
    return count
  }
}
