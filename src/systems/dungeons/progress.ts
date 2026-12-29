import query from "../../controllers/sqldatabase";
import log from "../../modules/logger";
import { rowCache, turns } from "../../services/datacache";
import { characterIdOf, needCharacterId } from "../characterids";
import { ensureColumn, sqlite } from "../columns";
import { asMode, type DungeonMode } from "./modes";

/** The day or week a character last had gear from each boss, per mode. */
interface Progress { gear: Record<string, number> }

const gearKey = (templateId: number, mode: DungeonMode) => `${templateId}:${mode}`;

const rows = rowCache<Progress>("dungeon_progress", async (username) => {
    const out: Progress = { gear: {} };
    const id = await characterIdOf(String(username));
    if (id === null) return out;
    for (const row of (await query("SELECT template_id, mode, period FROM dungeon_gear WHERE character_id = ?", [id])) as any[]) {
        const mode = asMode(row.mode);
        if (mode) out.gear[gearKey(Number(row.template_id), mode)] = Number(row.period);
    }
    return out;
}, { perPlayer: true });

const oneAtATime = turns();
const kept = async (username: string): Promise<Progress> => (await rows.get(username)) ?? { gear: {} };

async function write(username: string, next: Progress, sql: string, values: (characterId: number) => unknown[]): Promise<void> {
    try {
        await query(sql, values(await needCharacterId(username)) as any[]);
    } catch (error) {
        await rows.drop(username);
        throw error;
    }
    await rows.set(username, next);
}

export const dungeonProgress = {
    /** Takes the character's gear of a boss for the day or week that began at `period`. False when it has had it. */
    claimGear(username: string, templateId: number, mode: DungeonMode, period: number): Promise<boolean> {
        return oneAtATime(username, async () => {
            const before = await kept(username), key = gearKey(templateId, mode);
            if ((before.gear[key] ?? -1) >= period) return false;
            await write(username, { gear: { ...before.gear, [key]: period } },
                "INSERT INTO dungeon_gear (character_id, template_id, mode, period) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE period = ?",
                (id) => [id, templateId, mode, period, period]);
            return true;
        });
    },
};

/** The modes' columns and tables, for a database set up before there were modes. */
export async function ensureDungeonModes(): Promise<void> {
    const int = sqlite() ? "INTEGER" : "INT", big = sqlite() ? "INTEGER" : "BIGINT", mode = sqlite() ? "TEXT" : "VARCHAR(8)";
    try {
        await ensureColumn("dungeons", "modes", "TEXT");
        await ensureColumn("creature_templates", "heroic_loot_table_id", int);
        await ensureColumn("creature_templates", "mythic_loot_table_id", int);
        await ensureColumn("creature_abilities", "min_mode", mode);
        await query(`CREATE TABLE IF NOT EXISTS dungeon_gear (
            character_id ${big} NOT NULL, template_id ${int} NOT NULL, mode ${mode} NOT NULL, period ${big} NOT NULL,
            PRIMARY KEY (character_id, template_id, mode),
            FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE)`);
    } catch (error) {
        log.error(`[Dungeons] the columns and tables of dungeon modes are not in place, so modes cannot be kept until they are: ${error}`);
    }
}
