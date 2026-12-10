import { prisma } from "../lib/db";
import { redis } from "../lib/redis";

export async function priceItems(items: { id: string; qty: number }[]) {
  const cached = await redis.get(`prices:${items.map((i) => i.id).join(",")}`);
  if (cached) return Number(cached);
  const products = await prisma.product.findMany({ where: { id: { in: items.map((i) => i.id) } } });
  return items.reduce((sum, i) => sum + (products.find((p) => p.id === i.id)?.price ?? 0) * i.qty, 0);
}
