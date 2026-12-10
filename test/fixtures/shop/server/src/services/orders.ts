import { prisma } from "../lib/db";
import { stripe } from "../lib/stripe";
import { priceItems } from "./pricing";

export async function createOrder(userId: string, items: { id: string; qty: number }[]) {
  const total = await priceItems(items);
  const payment = await stripe.paymentIntents.create({ amount: total, currency: "usd" });
  const order = await prisma.order.create({
    data: { userId, total, status: payment.status },
  });
  return order;
}
