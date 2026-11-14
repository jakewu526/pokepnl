import "server-only";
import { Prisma } from "@/app/generated/prisma/client";

// Prisma returns money as Decimal so it never rounds; every caller here wants
// a plain number to do arithmetic with. Going through toString() rather than
// Decimal's own numeric accessor keeps this working whichever Decimal
// implementation the generated client ships.
function toNumber(value: Prisma.Decimal | null): number | null {
  return value == null ? null : parseFloat(value.toString());
}

// Blends a known cost basis with one more purchase of the same item.
//
// Two null cases, and they mean different things. An incoming cost of
// undefined means the user didn't tell us what they paid this time, which is
// an absence of information -- keep the basis we already had. An existing
// cost of null means we never knew the basis before, so the incoming figure
// becomes it outright. Only when both sides are known is there anything to
// average, and that average is weighted by quantity so ten cheap copies move
// the basis further than one expensive one.
//
// app/actions/trades.ts calls this directly: completing a live trade blends
// the two traders' bases exactly as a repeat purchase would.
export function mergeCost(
  existingCost: number | null,
  existingQty: number,
  incomingCost: number | undefined,
  incomingQty: number
): number | null {
  if (incomingCost == null) return existingCost;
  if (existingCost == null) return incomingCost;

  const totalSpend = existingCost * existingQty + incomingCost * incomingQty;
  return totalSpend / (existingQty + incomingQty);
}

// Identifies one position. A row is either a card or a sealed product, never
// both, and `condition` distinguishes an NM copy from a played one.
export type PositionKey = { cardId: string | null; sealedProductId: string | null; condition: string | null };

type LotRow = {
  quantity: number;
  costPerUnit: Prisma.Decimal | null;
  purchasedAt: Date;
  marketplace: string | null;
};

type LotSummary = {
  quantity: number;
  costPerUnit: number | null;
  firstPurchasedAt: Date | null;
  lastMarketplace: string | null;
};

// Folds a position's purchase lots into the four figures a CollectionItem
// needs. Kept free of database access so the cost-basis arithmetic can be
// exercised on plain objects.
//
// `lots` must be ordered oldest-first: the first lot dates the position, and
// the last one wins the marketplace. That last write is unconditional -- if
// the most recent purchase recorded no marketplace, the position reports
// none, rather than reaching further back for the last one that did.
function summarizeLots(lots: readonly LotRow[]): LotSummary {
  const summary: LotSummary = {
    quantity: 0,
    costPerUnit: null,
    firstPurchasedAt: null,
    lastMarketplace: null,
  };

  for (const lot of lots) {
    summary.costPerUnit = mergeCost(
      summary.costPerUnit,
      summary.quantity,
      toNumber(lot.costPerUnit) ?? undefined,
      lot.quantity
    );
    summary.quantity += lot.quantity;
    summary.firstPurchasedAt ??= lot.purchasedAt;
    summary.lastMarketplace = lot.marketplace;
  }

  return summary;
}

// The same filter selects this position's rows in all three tables.
function positionWhere(userId: string, key: PositionKey) {
  return key.cardId
    ? { userId, cardId: key.cardId, condition: key.condition }
    : { userId, sealedProductId: key.sealedProductId, condition: key.condition };
}

// Rebuilds one CollectionItem from the ledger that produced it.
//
// A position is never edited in place; it is derived. Every purchase is a
// PurchaseLot and every sale is a Transaction, and what the user owns is
// whatever those two add up to. Recomputing from scratch is why correcting a
// lot recorded three months ago produces the right answer today without
// anyone having to unwind the intervening rows.
//
// Every ledger write in app/actions/collection.ts, trades.ts and
// ebay-import.ts calls this before its own $transaction closes, so the
// derived row and its ledger commit or fail together and cannot drift apart.
//
// Throws when an edit would leave a position having sold more than it ever
// bought -- callers catch this and surface it as a validation message.
export async function recomputePosition(
  tx: Prisma.TransactionClient,
  userId: string,
  key: PositionKey
): Promise<void> {
  const where = positionWhere(userId, key);

  const lots = await tx.purchaseLot.findMany({ where, orderBy: { purchasedAt: "asc" } });
  const bought = summarizeLots(lots);

  const sold = await tx.transaction.aggregate({ where, _sum: { quantity: true } });
  const remaining = bought.quantity - (sold._sum.quantity ?? 0);

  const existing = await tx.collectionItem.findFirst({ where });

  if (remaining < 0) {
    throw new Error("This would reduce recorded purchases below what's already been sold.");
  }

  // Nothing left: the position is gone rather than held at zero, so it stops
  // appearing in the binder and in portfolio totals.
  if (remaining === 0) {
    if (existing) await tx.collectionItem.delete({ where: { id: existing.id } });
    return;
  }

  const data = {
    quantity: remaining,
    costPerUnit: bought.costPerUnit,
    createdAt: bought.firstPurchasedAt ?? new Date(),
    marketplace: bought.lastMarketplace,
  };

  if (existing) {
    await tx.collectionItem.update({ where: { id: existing.id }, data });
  } else {
    await tx.collectionItem.create({
      data: {
        userId,
        cardId: key.cardId,
        sealedProductId: key.sealedProductId,
        condition: key.condition,
        ...data,
      },
    });
  }
}
