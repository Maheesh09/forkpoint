import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import { createOrder } from "../services/orders";

export const ordersRouter = Router();

const OrderInput = z.object({ items: z.array(z.object({ id: z.string(), qty: z.number().int().positive() })) });

ordersRouter.post("/", requireAuth, async (req, res) => {
  const input = OrderInput.parse(req.body);
  const order = await createOrder(req.user.id, input.items);
  res.status(201).json(order);
});
