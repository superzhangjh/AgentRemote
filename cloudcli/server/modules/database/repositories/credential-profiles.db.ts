import { getConnection } from '@/modules/database/connection.js';
import type { CredentialProfileStoredRecord } from '@/shared/types.js';

// Reuse the existing per-user credential table; the value is encrypted by Providers.
const PROFILE_TYPE = 'agentremote_api_profile';

function rowToRecord(row: { id: number; user_id: number; credential_name: string; credential_value: string; created_at: string }): CredentialProfileStoredRecord {
  return { credentialId: `credential-${row.id}`, userId: row.user_id, name: row.credential_name, ciphertext: row.credential_value, createdAt: row.created_at };
}

function numericId(id: string): number {
  return /^credential-\d+$/.test(id) ? Number(id.slice('credential-'.length)) : -1;
}

/** Providers stores and retrieves encrypted user API-key profiles through this repository. */
export const credentialProfilesDb = {
  /** Providers and WebSocket can check ownership without loading the provider runtime registry. */
  canAccessSession(userId: number | string | null | undefined, sessionId: string): boolean {
    const session = getConnection().prepare(`SELECT open_code_server_id FROM sessions
      WHERE session_id = ? OR (provider = 'opencode' AND provider_session_id = ?)
      ORDER BY CASE WHEN session_id = ? THEN 0 ELSE 1 END LIMIT 1`).get(sessionId, sessionId, sessionId) as { open_code_server_id: string | null } | undefined;
    const serverId = session?.open_code_server_id;
    if (!serverId?.startsWith('credential:')) return true;
    const ownerId = this.owner(serverId.slice('credential:'.length));
    return ownerId !== null && Number(userId) === ownerId;
  },
  list(userId?: number): CredentialProfileStoredRecord[] {
    const rows = userId === undefined
      ? getConnection().prepare('SELECT * FROM user_credentials WHERE credential_type = ? AND is_active = 1 ORDER BY id').all(PROFILE_TYPE)
      : getConnection().prepare('SELECT * FROM user_credentials WHERE user_id = ? AND credential_type = ? AND is_active = 1 ORDER BY id').all(userId, PROFILE_TYPE);
    return (rows as Parameters<typeof rowToRecord>[0][]).map(rowToRecord);
  },
  get(userId: number, id: string): CredentialProfileStoredRecord | null {
    const row = getConnection().prepare('SELECT * FROM user_credentials WHERE user_id = ? AND id = ? AND credential_type = ? AND is_active = 1').get(userId, numericId(id), PROFILE_TYPE) as Parameters<typeof rowToRecord>[0] | undefined;
    return row ? rowToRecord(row) : null;
  },
  /** Deleted profiles retain only ownership so their historical sessions never become public. */
  owner(id: string): number | null {
    const row = getConnection().prepare('SELECT user_id FROM user_credentials WHERE id = ? AND credential_type = ?').get(numericId(id), PROFILE_TYPE) as { user_id: number } | undefined;
    return row?.user_id ?? null;
  },
  create(userId: number, name: string, ciphertext: string): CredentialProfileStoredRecord {
    const result = getConnection().prepare('INSERT INTO user_credentials (user_id, credential_name, credential_type, credential_value) VALUES (?, ?, ?, ?)').run(userId, name, PROFILE_TYPE, ciphertext);
    return this.get(userId, `credential-${result.lastInsertRowid}`)!;
  },
  update(userId: number, id: string, name: string, ciphertext: string): void {
    getConnection().prepare('UPDATE user_credentials SET credential_name = ?, credential_value = ? WHERE user_id = ? AND id = ? AND credential_type = ?').run(name, ciphertext, userId, numericId(id), PROFILE_TYPE);
  },
  delete(userId: number, id: string): boolean {
    return getConnection().prepare("UPDATE user_credentials SET credential_value = '', is_active = 0 WHERE user_id = ? AND id = ? AND credential_type = ? AND is_active = 1").run(userId, numericId(id), PROFILE_TYPE).changes > 0;
  },
};
