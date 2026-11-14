import { prisma } from "@/lib/prisma";
import { getLatestPrices } from "@/lib/cards";
import { getLatestSealedPrices } from "@/lib/sealed";
import { CONDITION_MULTIPLIERS, type Condition } from "@/lib/condition";
import type { PricePoint } from "@/lib/cards";

// Money arrives from Prisma as Decimal so nothing rounds in transit; every
// figure below is arithmetic, so each one is converted once at the boundary.
type Decimalish = { toString(): string };

function toNumber(value: Decimalish | null | undefined): number | null {
  return value == null ? null : parseFloat(value.toString());
}

function toNumberOrZero(value: Decimalish | null | undefined): number {
  return toNumber(value) ?? 0;
}

// Every date this module hands to the UI is a plain YYYY-MM-DD day, never a
// timestamp: the transactions and dashboard views group by day, and a day is
// also what sorts correctly as a string.
function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// A row points at either a card or a sealed product. Both foreign keys are
// onDelete: SetNull, so a deleted catalog entry leaves the row's own
// itemName intact while the relation goes null -- the id and image fall away
// together rather than pointing at something that no longer exists.
type ItemRelations = {
  cardId: string | null;
  sealedProductId: string | null;
  card: { imageUrl: string | null } | null;
  sealedProduct: { imageUrl: string | null } | null;
};

function itemIdentity(row: ItemRelations): Pick<TransactionListItem, "itemType" | "itemId" | "imageUrl"> {
  return {
    itemType: row.cardId ? "card" : "sealed",
    itemId: row.cardId ?? row.sealedProductId ?? null,
    imageUrl: row.card?.imageUrl ?? row.sealedProduct?.imageUrl ?? null,
  };
}

export type PnlSummary = {
  realizedProfit: number;
  unrealizedProfit: number;
  itemsWithUnknownCost: number;
  realizedRevenue: number;
  realizedCogs: number;
  realizedFees: number;
  netMarginPct: number;
  realizedRoiPct: number;
};

// Realized figures come from sales that carry a profit; unrealized ones are
// marked to today's price on what is still held.
//
// Note the split in where the sums happen. Profit, fees and shipping are
// totalled by Postgres as exact decimals and converted once. Revenue and COGS
// cannot be: both need salePricePerUnit x quantity per row, which _sum has no
// way to express, so those rows are pulled and reduced here. Moving either
// side to the other would change the last decimal place of the result.
export async function getPnlSummary(userId: string): Promise<PnlSummary> {
  const realizedWhere = { userId, profit: { not: null } };

  const [items, realizedAgg, soldRows] = await Promise.all([
    prisma.collectionItem.findMany({
      where: { userId },
      select: { cardId: true, sealedProductId: true, condition: true, quantity: true, costPerUnit: true },
    }),
    prisma.transaction.aggregate({
      where: realizedWhere,
      _sum: { profit: true, feesTotal: true, shippingCost: true },
    }),
    prisma.transaction.findMany({
      where: realizedWhere,
      select: { quantity: true, costPerUnit: true, salePricePerUnit: true },
    }),
  ]);

  let realizedRevenue = 0;
  let realizedCogs = 0;
  for (const row of soldRows) {
    realizedRevenue += toNumberOrZero(row.salePricePerUnit) * row.quantity;
    // A sale with no recorded cost contributes revenue but no COGS, which is
    // what makes realizedRoiPct understate rather than divide by nothing.
    if (row.costPerUnit != null) {
      realizedCogs += toNumberOrZero(row.costPerUnit) * row.quantity;
    }
  }

  const [cardPrices, sealedPrices] = await Promise.all([
    getLatestPrices(items.flatMap((i) => (i.cardId ? [i.cardId] : []))),
    getLatestSealedPrices(items.flatMap((i) => (i.sealedProductId ? [i.sealedProductId] : []))),
  ]);

  let unrealizedProfit = 0;
  let itemsWithUnknownCost = 0;
  for (const item of items) {
    // Counted and skipped, not treated as free: a holding whose cost was
    // never recorded has no gain to report, and the count is what the
    // dashboard uses to say so out loud.
    if (item.costPerUnit == null) {
      itemsWithUnknownCost += 1;
      continue;
    }
    const cost = toNumberOrZero(item.costPerUnit);

    if (item.cardId) {
      const priceInfo = cardPrices.get(item.cardId);
      if (!priceInfo) continue;
      // A card's market price is quoted near-mint; anything else is worth a
      // fraction of it.
      const multiplier = CONDITION_MULTIPLIERS[(item.condition as Condition) ?? "NM"] ?? 1;
      unrealizedProfit += (priceInfo.price * multiplier - cost) * item.quantity;
    } else if (item.sealedProductId) {
      const priceInfo = sealedPrices.get(item.sealedProductId);
      if (!priceInfo) continue;
      unrealizedProfit += (priceInfo.price - cost) * item.quantity;
    }
  }

  const realizedProfit = toNumberOrZero(realizedAgg._sum.profit);
  const realizedFees = toNumberOrZero(realizedAgg._sum.feesTotal) + toNumberOrZero(realizedAgg._sum.shippingCost);

  return {
    realizedProfit,
    unrealizedProfit,
    itemsWithUnknownCost,
    realizedRevenue,
    realizedCogs,
    realizedFees,
    netMarginPct: realizedRevenue !== 0 ? realizedProfit / realizedRevenue : 0,
    realizedRoiPct: realizedCogs !== 0 ? realizedProfit / realizedCogs : 0,
  };
}

// Cumulative realized profit, one point per day that had a sale. Same shape
// as a card's price history so the dashboard can draw it with the same chart.
export async function getRealizedProfitHistory(userId: string): Promise<PricePoint[]> {
  const rows = await prisma.transaction.findMany({
    where: { userId, profit: { not: null } },
    select: { profit: true, soldAt: true },
    orderBy: { soldAt: "asc" },
  });

  const profitByDay = new Map<string, number>();
  for (const row of rows) {
    const day = dayKey(row.soldAt);
    profitByDay.set(day, (profitByDay.get(day) ?? 0) + toNumberOrZero(row.profit));
  }

  let running = 0;
  return Array.from(profitByDay.keys())
    .sort()
    .map((date) => {
      running += profitByDay.get(date)!;
      return { date, price: running };
    });
}

export type TransactionListItem = {
  id: string;
  itemName: string;
  condition: string | null;
  quantity: number;
  costPerUnit: number | null;
  salePricePerUnit: number;
  feesTotal: number | null;
  shippingCost: number | null;
  profit: number | null;
  soldAt: string;
  marketplace: string | null;
  itemType: "card" | "sealed";
  itemId: string | null;
  imageUrl: string | null;
};

type TransactionRow = ItemRelations & {
  id: string;
  itemName: string;
  condition: string | null;
  quantity: number;
  costPerUnit: Decimalish | null;
  salePricePerUnit: Decimalish;
  feesTotal: Decimalish | null;
  shippingCost: Decimalish | null;
  profit: Decimalish | null;
  soldAt: Date;
  marketplace: string | null;
};

function toTransactionListItem(row: TransactionRow): TransactionListItem {
  return {
    id: row.id,
    itemName: row.itemName,
    condition: row.condition,
    quantity: row.quantity,
    costPerUnit: toNumber(row.costPerUnit),
    salePricePerUnit: toNumberOrZero(row.salePricePerUnit),
    feesTotal: toNumber(row.feesTotal),
    shippingCost: toNumber(row.shippingCost),
    profit: toNumber(row.profit),
    soldAt: dayKey(row.soldAt),
    marketplace: row.marketplace,
    ...itemIdentity(row),
  };
}

const itemImages = {
  card: { select: { imageUrl: true } },
  sealedProduct: { select: { imageUrl: true } },
} as const;

const itemNamesAndImages = {
  card: { select: { name: true, imageUrl: true } },
  sealedProduct: { select: { name: true, imageUrl: true } },
} as const;

export async function getTransactionHistory(
  userId: string,
  limit?: number,
  skip?: number
): Promise<TransactionListItem[]> {
  const rows = await prisma.transaction.findMany({
    where: { userId },
    orderBy: { soldAt: "desc" },
    take: limit,
    skip,
    include: itemImages,
  });

  return rows.map(toTransactionListItem);
}

export async function getTransactionCount(userId: string): Promise<number> {
  return prisma.transaction.count({ where: { userId } });
}

export type PurchaseListItem = {
  id: string;
  itemName: string;
  condition: string | null;
  quantity: number;
  costPerUnit: number | null;
  purchasedAt: string;
  marketplace: string | null;
  itemType: "card" | "sealed";
  itemId: string | null;
  imageUrl: string | null;
};

type NamedItemRelations = {
  cardId: string | null;
  sealedProductId: string | null;
  card: { name: string; imageUrl: string | null } | null;
  sealedProduct: { name: string; imageUrl: string | null } | null;
};

type PurchaseRow = NamedItemRelations & {
  id: string;
  condition: string | null;
  quantity: number;
  costPerUnit: Decimalish | null;
  marketplace: string | null;
};

// Shared by the two purchase views, which differ only in which date column
// they are built from: a CollectionItem is dated by when the position opened,
// a PurchaseLot by when that particular buy happened.
function toPurchaseListItem(row: PurchaseRow, purchasedAt: Date): PurchaseListItem {
  return {
    id: row.id,
    itemName: row.card?.name ?? row.sealedProduct?.name ?? "Unknown item",
    condition: row.condition,
    quantity: row.quantity,
    costPerUnit: toNumber(row.costPerUnit),
    purchasedAt: dayKey(purchasedAt),
    marketplace: row.marketplace,
    ...itemIdentity(row),
  };
}

// One row per position currently held -- the dashboard's "recently added"
// glance. Its marketplace is the most recent lot's, since a merged position
// can be built from buys made in different places.
export async function getPurchaseHistory(userId: string, limit?: number, skip?: number): Promise<PurchaseListItem[]> {
  const rows = await prisma.collectionItem.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: limit,
    skip,
    include: itemNamesAndImages,
  });

  return rows.map((row) => toPurchaseListItem(row, row.createdAt));
}

export async function getPurchaseCount(userId: string): Promise<number> {
  return prisma.collectionItem.count({ where: { userId } });
}

// One row per buy event, never merged -- what /transactions lists and lets
// the user edit, as opposed to getPurchaseHistory's per-position view.
export async function getAllPurchaseLots(userId: string, limit?: number, skip?: number): Promise<PurchaseListItem[]> {
  const rows = await prisma.purchaseLot.findMany({
    where: { userId },
    orderBy: { purchasedAt: "desc" },
    take: limit,
    skip,
    include: itemNamesAndImages,
  });

  return rows.map((row) => toPurchaseListItem(row, row.purchasedAt));
}

export async function getPurchaseLotCount(userId: string): Promise<number> {
  return prisma.purchaseLot.count({ where: { userId } });
}

export type ClosedPosition = {
  cardId: string | null;
  sealedProductId: string | null;
  condition: string | null;
  itemName: string;
  setName: string | null;
  imageUrl: string | null;
  itemType: "card" | "sealed";
  quantity: number;
  avgCostPerUnit: number | null;
  avgSalePricePerUnit: number;
  totalProfit: number | null;
  lastSoldAt: string;
};

type ClosedPositionAgg = {
  cardId: string | null;
  sealedProductId: string | null;
  condition: string | null;
  itemName: string;
  setName: string | null;
  imageUrl: string | null;
  boughtQty: number;
  costSum: number;
  costKnownQty: number;
  soldQty: number;
  saleSum: number;
  feesSum: number;
  shippingSum: number;
  lastSoldAt: string;
};

function closedPositionKey(cardId: string | null, sealedProductId: string | null, condition: string | null): string {
  const item = cardId ?? "s:" + sealedProductId;
  return item + "|" + (condition ?? "");
}

// Positions bought and then sold all the way back out. They have no
// CollectionItem left -- recomputePosition deletes it the moment the
// remaining quantity hits zero -- so they are rebuilt here from the
// PurchaseLot and Transaction ledger instead of read off a stored row.
//
// Buying the same key again reopens the position, folding its old history
// back in, so anything currently held is excluded even if it was closed out
// at some point in the past.
export async function getClosedPositions(userId: string): Promise<ClosedPosition[]> {
  const [lots, sales] = await Promise.all([
    prisma.purchaseLot.findMany({
      where: { userId },
      select: { cardId: true, sealedProductId: true, condition: true, quantity: true, costPerUnit: true },
    }),
    prisma.transaction.findMany({
      where: { userId },
      select: {
        cardId: true,
        sealedProductId: true,
        condition: true,
        quantity: true,
        salePricePerUnit: true,
        feesTotal: true,
        shippingCost: true,
        soldAt: true,
        itemName: true,
        card: { select: { imageUrl: true, set: { select: { name: true } } } },
        sealedProduct: { select: { imageUrl: true, set: { select: { name: true } } } },
      },
    }),
  ]);

  const byPosition = new Map<string, ClosedPositionAgg>();

  function aggFor(cardId: string | null, sealedProductId: string | null, condition: string | null): ClosedPositionAgg {
    const k = closedPositionKey(cardId, sealedProductId, condition);
    let agg = byPosition.get(k);
    if (!agg) {
      agg = {
        cardId,
        sealedProductId,
        condition,
        // PurchaseLot carries no name or image, so identity stays blank until
        // a sale row supplies it below. A key seen only in lots is still open
        // by definition and gets filtered out before any of this is read.
        itemName: "",
        setName: null,
        imageUrl: null,
        boughtQty: 0,
        costSum: 0,
        costKnownQty: 0,
        soldQty: 0,
        saleSum: 0,
        feesSum: 0,
        shippingSum: 0,
        lastSoldAt: "",
      };
      byPosition.set(k, agg);
    }
    return agg;
  }

  for (const lot of lots) {
    const agg = aggFor(lot.cardId, lot.sealedProductId, lot.condition);
    agg.boughtQty += lot.quantity;
    // Quantity whose cost is unknown is excluded from both sides of the
    // average rather than counted as zero.
    if (lot.costPerUnit != null) {
      agg.costSum += toNumberOrZero(lot.costPerUnit) * lot.quantity;
      agg.costKnownQty += lot.quantity;
    }
  }

  for (const sale of sales) {
    const agg = aggFor(sale.cardId, sale.sealedProductId, sale.condition);
    const imageUrl = sale.card?.imageUrl ?? sale.sealedProduct?.imageUrl ?? null;

    agg.itemName = sale.itemName;
    agg.setName = sale.card?.set?.name ?? sale.sealedProduct?.set?.name ?? null;
    if (imageUrl) agg.imageUrl = imageUrl;

    agg.soldQty += sale.quantity;
    agg.saleSum += toNumberOrZero(sale.salePricePerUnit) * sale.quantity;
    // Fees and shipping are per sale, not per unit.
    agg.feesSum += toNumberOrZero(sale.feesTotal);
    agg.shippingSum += toNumberOrZero(sale.shippingCost);

    const day = dayKey(sale.soldAt);
    if (day > agg.lastSoldAt) agg.lastSoldAt = day;
  }

  const closed: ClosedPosition[] = [];
  for (const agg of byPosition.values()) {
    if (agg.soldQty === 0) continue;
    if (agg.boughtQty - agg.soldQty !== 0) continue;

    const avgCostPerUnit = agg.costKnownQty > 0 ? agg.costSum / agg.costKnownQty : null;

    // Derived from the position's current blended cost, not from each
    // Transaction's stored profit. That column is frozen at whatever basis
    // was known when the sale happened, and a lot added later -- backfilling
    // a purchase made before any of this was tracked -- folds into the
    // position's cost without rewriting history, which would otherwise leave
    // a real cost basis sitting next to a stale null profit.
    const totalProfit =
      avgCostPerUnit != null ? agg.saleSum - avgCostPerUnit * agg.soldQty - agg.feesSum - agg.shippingSum : null;

    closed.push({
      cardId: agg.cardId,
      sealedProductId: agg.sealedProductId,
      condition: agg.condition,
      itemName: agg.itemName,
      setName: agg.setName,
      imageUrl: agg.imageUrl,
      itemType: agg.cardId ? "card" : "sealed",
      quantity: agg.soldQty,
      avgCostPerUnit,
      avgSalePricePerUnit: agg.saleSum / agg.soldQty,
      totalProfit,
      lastSoldAt: agg.lastSoldAt,
    });
  }

  closed.sort((a, b) => (a.lastSoldAt < b.lastSoldAt ? 1 : a.lastSoldAt > b.lastSoldAt ? -1 : 0));
  return closed;
}

export type TradeMovement = { itemName: string; quantity: number; imageUrl: string | null };

export type TradeListItem = {
  groupId: string;
  source: "MANUAL" | "LIVE";
  givenItems: TradeMovement[];
  receivedItems: TradeMovement[];
  // The friend's name for a LIVE trade, the freeform note for a MANUAL one,
  // or null when neither was recorded.
  counterpartyLabel: string | null;
  tradedAt: string;
};

// The trading side of the transactions page. No price or profit column
// appears anywhere here: a trade is an exchange of items, not a sale, and is
// deliberately never presented as one.
//
// Trade stores one row per item movement, with every row from a single trade
// event sharing a groupId. Rows are fetched whole and regrouped into events
// in memory -- the same fetch-all-then-paginate approach the buys, sells and
// merged views already use -- so limit and skip apply to events, not rows.
export async function getTradeHistory(userId: string, limit?: number, skip?: number): Promise<TradeListItem[]> {
  const rows = await prisma.trade.findMany({
    where: { userId },
    orderBy: { tradedAt: "desc" },
    include: {
      ...itemImages,
      counterpartyUser: { select: { name: true, email: true } },
    },
  });

  const events = new Map<string, TradeListItem>();
  for (const row of rows) {
    let event = events.get(row.groupId);
    if (!event) {
      event = {
        groupId: row.groupId,
        source: row.source,
        givenItems: [],
        receivedItems: [],
        counterpartyLabel: row.counterpartyUser
          ? row.counterpartyUser.name ?? row.counterpartyUser.email
          : row.counterpartyNote,
        tradedAt: dayKey(row.tradedAt),
      };
      events.set(row.groupId, event);
    }

    const movement: TradeMovement = {
      itemName: row.itemName,
      quantity: row.quantity,
      imageUrl: row.card?.imageUrl ?? row.sealedProduct?.imageUrl ?? null,
    };
    (row.direction === "GIVEN" ? event.givenItems : event.receivedItems).push(movement);
  }

  // tradedAt is day-precision, so same-day events tie. Sort is stable, which
  // leaves those ties in the order the rows arrived -- newest first.
  const sorted = Array.from(events.values()).sort((a, b) =>
    a.tradedAt < b.tradedAt ? 1 : a.tradedAt > b.tradedAt ? -1 : 0
  );

  if (skip == null && limit == null) return sorted;
  const from = skip ?? 0;
  return sorted.slice(from, limit != null ? from + limit : undefined);
}

export async function getTradeCount(userId: string): Promise<number> {
  const rows = await prisma.trade.findMany({ where: { userId }, select: { groupId: true }, distinct: ["groupId"] });
  return rows.length;
}

export type PositionLedger = {
  purchases: PurchaseListItem[];
  sales: TransactionListItem[];
};

// Everything behind a single position: every lot that built it up and every
// sale that drew it back down.
//
// Matched on the position's current condition, which means editing a
// position's condition hides lots and sales recorded under the old value --
// the same key convention CollectionItem's own unique constraint relies on.
export async function getPositionLedger(
  userId: string,
  key: { cardId: string | null; sealedProductId: string | null; condition: string | null }
): Promise<PositionLedger> {
  const where = key.cardId
    ? { userId, cardId: key.cardId, condition: key.condition }
    : { userId, sealedProductId: key.sealedProductId, condition: key.condition };

  const [lotRows, saleRows] = await Promise.all([
    prisma.purchaseLot.findMany({
      where,
      orderBy: { purchasedAt: "desc" },
      include: itemNamesAndImages,
    }),
    prisma.transaction.findMany({
      where,
      orderBy: { soldAt: "desc" },
      include: itemImages,
    }),
  ]);

  return {
    purchases: lotRows.map((row) => toPurchaseListItem(row, row.purchasedAt)),
    sales: saleRows.map(toTransactionListItem),
  };
}
