// The only thing the bot stores: the token Slack issued when each workspace installed it.
// Not needed in Socket Mode, where the one workspace's token comes from the environment.
// Losing this file loses no polls; workspaces would reinstall to get tallies updating again.

import { DatabaseSync } from 'node:sqlite';

export class TokenStore {
    private db: DatabaseSync;

    constructor(path: string) {
        this.db = new DatabaseSync(path);
        this.db.exec(`CREATE TABLE IF NOT EXISTS installations (
            id TEXT PRIMARY KEY,   -- team id, or enterprise id for an org-wide install
            data TEXT NOT NULL,    -- the installation as Bolt gave it to us (JSON, includes the bot token)
            updated_at TEXT NOT NULL
        )`);
    }

    save(id: string, data: unknown): void {
        this.db.prepare(`INSERT INTO installations (id, data, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
            .run(id, JSON.stringify(data), new Date().toISOString());
    }

    get<T>(id: string): T | undefined {
        const row = this.db.prepare('SELECT data FROM installations WHERE id = ?').get(id) as { data: string } | undefined;
        return row ? JSON.parse(row.data) as T : undefined;
    }

    delete(id: string): void {
        this.db.prepare('DELETE FROM installations WHERE id = ?').run(id);
    }
}
