import crypto from 'node:crypto';
import os from 'node:os';
import { getDeviceId } from '../core/constants.mjs';

export class LeaseManager {
  constructor(stateDb, { deviceId = getDeviceId(os.hostname()), writerEpoch = 1, pid = process.pid } = {}) {
    this.db = stateDb;
    this.deviceId = deviceId;
    this.writerEpoch = writerEpoch;
    this.pid = pid;
  }

  acquire(leaseScope, { ttlMs = 60_000, ownerId = `${this.deviceId}:${this.pid}:${crypto.randomBytes(4).toString('hex')}`, now = Date.now() } = {}) {
    const expiresAt = now + ttlMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT * FROM leases WHERE lease_scope = ?').get(leaseScope);
      if (existing) {
        if (existing.writer_epoch > this.writerEpoch) {
          this.db.exec('ROLLBACK');
          return { acquired: false, reason: 'stale_writer_epoch', holder: existing };
        }
        if (existing.expires_at > now && existing.owner_id !== ownerId) {
          this.db.exec('ROLLBACK');
          return { acquired: false, reason: 'held', holder: existing };
        }
      }
      this.db.prepare(`
        INSERT INTO leases(lease_scope, owner_id, device_id, pid, writer_epoch, acquired_at, heartbeat_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(lease_scope) DO UPDATE SET
          owner_id = excluded.owner_id,
          device_id = excluded.device_id,
          pid = excluded.pid,
          writer_epoch = excluded.writer_epoch,
          acquired_at = excluded.acquired_at,
          heartbeat_at = excluded.heartbeat_at,
          expires_at = excluded.expires_at
      `).run(leaseScope, ownerId, this.deviceId, this.pid, this.writerEpoch, now, now, expiresAt);
      this.db.exec('COMMIT');
      return { acquired: true, leaseScope, ownerId, expiresAt, writerEpoch: this.writerEpoch };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  heartbeat(leaseScope, ownerId, { ttlMs = 60_000, now = Date.now() } = {}) {
    const res = this.db.prepare(`
      UPDATE leases
      SET heartbeat_at = ?, expires_at = ?
      WHERE lease_scope = ? AND owner_id = ? AND writer_epoch = ?
    `).run(now, now + ttlMs, leaseScope, ownerId, this.writerEpoch);
    return res.changes > 0;
  }

  release(leaseScope, ownerId) {
    const res = this.db.prepare('DELETE FROM leases WHERE lease_scope = ? AND owner_id = ?').run(leaseScope, ownerId);
    return res.changes > 0;
  }

  listActive(now = Date.now()) {
    return this.db.prepare('SELECT * FROM leases WHERE expires_at > ? ORDER BY lease_scope').all(now);
  }

  withLease(leaseScope, fn, opts = {}) {
    const lock = this.acquire(leaseScope, opts);
    if (!lock.acquired) {
      throw Object.assign(new Error(`Unable to acquire lease '${leaseScope}': ${lock.reason}`), {
        code: lock.reason === 'stale_writer_epoch' ? 'STALE_WRITER_EPOCH' : 'LEASE_HELD',
        holder: lock.holder,
      });
    }
    try {
      return fn(lock);
    } finally {
      this.release(leaseScope, lock.ownerId);
    }
  }
}
