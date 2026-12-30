import query from "../../controllers/sqldatabase";
import type { Batch } from "../../services/batch";
import { rowCache, turns } from "../../services/datacache";
import { characterIdOf, needCharacterId } from "../characterids";

/** What a character has from battlegrounds: its battles, and until when it cannot queue. */
export interface BattleRecord { wins: number; losses: number; kills: number; deaths: number; lockedUntil: number }

const none = (): BattleRecord => ({ wins: 0, losses: 0, kills: 0, deaths: 0, lockedUntil: 0 });
const rows = rowCache<BattleRecord>("battleground_characters", async (username) => {
    const id = await characterIdOf(String(username));
    const [row] = id === null ? [] : ((await query("SELECT * FROM battleground_characters WHERE character_id = ?", [id])) as any[]);
    if (!row) return none();
    const n = (value: unknown) => Number(value) || 0;
    return { wins: n(row.wins), losses: n(row.losses), kills: n(row.kills), deaths: n(row.deaths), lockedUntil: n(row.locked_until) };
}, { perPlayer: true });

const SET = "wins = ?, losses = ?, kills = ?, deaths = ?, locked_until = ?";
const statement = (id: number, one: BattleRecord) => {
    const values = [one.wins, one.losses, one.kills, one.deaths, one.lockedUntil];
    return {
        sql: `INSERT INTO battleground_characters (character_id, wins, losses, kills, deaths, locked_until) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ${SET}`,
        values: [id, ...values, ...values],
    };
};

const oneAtATime = turns();

export const battleRecords = {
    of: async (username: string): Promise<BattleRecord> => (await rows.get(username)) ?? none(),
    /** Changes a character's record, alone; `change` may refuse with null. The record after, or null. */
    change(username: string, change: (before: BattleRecord) => BattleRecord | null): Promise<BattleRecord | null> {
        return oneAtATime(username.toLowerCase(), async () => {
            const next = change(await battleRecords.of(username));
            if (!next) return null;
            const { sql, values } = statement(await needCharacterId(username), next);
            try { await query(sql, values as any[]); } catch (error) { await rows.drop(username); throw error; }
            await rows.set(username, next);
            return next;
        });
    },
    /** The same within a transaction that other systems have a part in. */
    async changeIn(batch: Batch, username: string, change: (before: BattleRecord) => BattleRecord | null): Promise<BattleRecord | null> {
        await batch.hold(oneAtATime, username.toLowerCase());
        const next = change(await battleRecords.of(username));
        if (!next) return null;
        batch.add(statement(await needCharacterId(username), next));
        batch.kept(() => rows.set(username, next));
        batch.undone(() => rows.drop(username));
        return next;
    },
};
