import assetCache from "../../services/assetCache";
import auctions, { type AuctionRow } from "../../systems/auctions";
import { currentRules, timeBand, unitWorth } from "../../systems/auctionrules";
import { coinsOf } from "../../systems/currency";
import { readNpcList } from "../../systems/npcStreaming";
import { npcSpot } from "../../systems/npcwalk";
import { Events, listener } from "../../systems/events";
import { packetManager, type AuctionView } from "../packet_manager";
import { isQuestRateLimited, isTrading, npcReach, sendBelongingsOf, sendMailNoticeTo, sendPacket, subscriptionLocked } from "../receiver";
import type { PacketContext } from "./context";

// The auction house, used through an auctioneer NPC (systems/auctions.ts keeps the listings).

export const handles: ReadonlySet<string> = new Set(["AUCTION_OPEN", "AUCTION_SEARCH", "AUCTION_POST", "AUCTION_BUY", "AUCTION_MINE", "AUCTION_CANCEL"]);

/** Whether players use the auction house through this NPC. A hidden one is not there. */
export function isAuctioneer(npc: Pick<Npc, "auctioneer" | "hidden"> | null | undefined): boolean {
  return !!npc && npc.auctioneer === true && !npc.hidden;
}

const lower = (name: unknown) => String(name ?? "").toLowerCase();
/** A name as players read it. */
const named = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
const mapName = (map: unknown) => String(map ?? "").replaceAll(".json", "");

/** Why a player cannot use the auction house through this NPC, or null when they can. */
function cannotAuction(who: any, npc: Npc | undefined): string | null {
  if (!isAuctioneer(npc)) return "They are not an auctioneer.";
  if (isTrading(who.username)) return "You cannot use the auction house while trading.";
  if (who.isDead || who.isGhost) return "You cannot use the auction house while dead.";
  const pos = who.location?.position;
  // Not within reach, which is also what a position that cannot be read comes to.
  const there = npcSpot(npc!);
  const near = !!pos && Math.hypot(Number(pos.x) - there.x, Number(pos.y) - there.y) <= npcReach();
  if (mapName(who.location?.map) !== there.map || !near) return "You are too far from the auctioneer.";
  return null;
}

/** The auctioneer a request names, once the player may use it; null, once they have been told why not. */
async function auctioneerFor(wt: any, who: any, npcId: unknown): Promise<Npc | null> {
  if (subscriptionLocked(wt, who, "auction")) return null;
  if (isQuestRateLimited(`auction:${wt.data.id}`)) {
    sendPacket(wt, packetManager.auctionAnswer({ ok: false, message: "You are doing that too fast." }));
    return null;
  }
  const npc = (await readNpcList()).find((held) => Number(held.id) === Number(npcId));
  const reason = cannotAuction(who, npc);
  if (reason) {
    sendPacket(wt, packetManager.auctionAnswer({ ok: false, message: reason }));
    return null;
  }
  return npc!;
}

/** Listings as `viewer` is shown them: each item as mail shows one. */
async function viewsOf(rows: AuctionRow[], viewer: string, now = Date.now()): Promise<AuctionView[]> {
  const definitions = new Map((((await assetCache.get("items")) as Item[]) || []).map((item) => [lower(item.name), item]));
  return rows.map((row) => ({
    id: row.id,
    item: { ...(definitions.get(lower(row.item)) ?? { name: row.item }), quantity: row.quantity },
    quantity: row.quantity,
    price: coinsOf(row.price),
    unit: coinsOf(unitWorth(row.price, row.quantity)),
    seller: named(row.seller),
    band: timeBand(row.expires_at, now),
    own: row.seller === lower(viewer),
  }));
}

async function sendList(wt: any, viewer: string, npcId: number, q: Parameters<typeof auctions.search>[0]): Promise<void> {
  const found = await auctions.search(q);
  sendPacket(wt, packetManager.auctionList({ npcId, rows: await viewsOf(found.rows, viewer), page: found.page, pages: found.pages, rules: currentRules() }));
}

/** Opens the auction house at this auctioneer: the first page of listings, or why the player cannot use it. Talking to an auctioneer does this too. */
export async function openAuctionFor(wt: any, who: any, npcId: unknown): Promise<void> {
  const npc = await auctioneerFor(wt, who, npcId);
  if (npc) await sendList(wt, who.username, Number(npc.id), { page: 1 });
}

/** Guests may look, not deal: what an auction sends goes by mail, which they cannot have. */
function refusedGuest(wt: any, who: any): boolean {
  if (!who.isGuest) return false;
  sendPacket(wt, packetManager.auctionAnswer({ ok: false, message: "Please create an account to use that feature." }));
  return true;
}

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {

      case "AUCTION_OPEN": {
        if (!currentPlayer) return;
        await openAuctionFor(wt, currentPlayer, (data as any)?.npcId);
        break;
      }

      case "AUCTION_SEARCH": {
        if (!currentPlayer) return;
        const npc = await auctioneerFor(wt, currentPlayer, (data as any)?.npcId);
        if (!npc) break;
        const { text, type: itemType, quality, sort, page } = (data as any) ?? {};
        await sendList(wt, currentPlayer.username, Number(npc.id), { text, type: itemType, quality, sort, page });
        break;
      }

      case "AUCTION_MINE": {
        if (!currentPlayer) return;
        const npc = await auctioneerFor(wt, currentPlayer, (data as any)?.npcId);
        if (!npc) break;
        sendPacket(wt, packetManager.auctionMine({ rows: await viewsOf(await auctions.mine(currentPlayer.username), currentPlayer.username) }));
        break;
      }

      case "AUCTION_POST": {
        if (!currentPlayer) return;
        if (refusedGuest(wt, currentPlayer)) break;
        const npc = await auctioneerFor(wt, currentPlayer, (data as any)?.npcId);
        if (!npc) break;
        const { item, quantity, price, hours } = (data as any) ?? {};
        const posted = await auctions.post(currentPlayer.username, { item, quantity, price, hours });
        sendPacket(wt, packetManager.auctionAnswer({ ok: posted.ok, message: posted.message }));
        if (!posted.ok || !posted.auction) break;
        await sendBelongingsOf(currentPlayer);
        // The listing as stored: the item as the bags name it, the price in copper worth.
        const stored = posted.auction;
        listener.emit(Events.AUCTION_POSTED, {
          player: currentPlayer, npcId: Number(npc.id), item: stored.item, quantity: stored.quantity, price: stored.price,
          hours: Math.round((stored.expires_at - stored.listed_at) / 3_600_000), auction: stored,
        });
        break;
      }

      case "AUCTION_BUY": {
        if (!currentPlayer) return;
        if (refusedGuest(wt, currentPlayer)) break;
        const npc = await auctioneerFor(wt, currentPlayer, (data as any)?.npcId);
        if (!npc) break;
        const id = Number((data as any)?.id);
        // Read first: the seller is told of the coins mailed to them.
        const listing = await auctions.get(id);
        const bought = await auctions.buy(currentPlayer.username, id);
        sendPacket(wt, packetManager.auctionAnswer({ ok: bought.ok, message: bought.message }));
        if (!bought.ok || !listing) break;
        await sendBelongingsOf(currentPlayer);
        await sendMailNoticeTo(currentPlayer.username, true);
        await sendMailNoticeTo(listing.seller, true);
        listener.emit(Events.AUCTION_SOLD, { player: currentPlayer, npcId: Number(npc.id), auction: listing });
        break;
      }

      case "AUCTION_CANCEL": {
        if (!currentPlayer) return;
        if (refusedGuest(wt, currentPlayer)) break;
        const npc = await auctioneerFor(wt, currentPlayer, (data as any)?.npcId);
        if (!npc) break;
        const id = Number((data as any)?.id);
        const listing = await auctions.get(id);
        // At an auctioneer every player cancels as a player: staff cancel from the control panel.
        const cancelled = await auctions.cancel(currentPlayer.username, id);
        sendPacket(wt, packetManager.auctionAnswer({ ok: cancelled.ok, message: cancelled.message }));
        if (!cancelled.ok || !listing) break;
        await sendBelongingsOf(currentPlayer);
        await sendMailNoticeTo(listing.seller, true);
        listener.emit(Events.AUCTION_CANCELLED, { player: currentPlayer, npcId: Number(npc.id), auction: listing });
        break;
      }
  }
}
