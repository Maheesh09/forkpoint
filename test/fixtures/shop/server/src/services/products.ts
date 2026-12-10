import { prisma } from "../lib/db";

export async function listProducts() {
  return prisma.product.findMany({ orderBy: { name: "asc" } });
}
