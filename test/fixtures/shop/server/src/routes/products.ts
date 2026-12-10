import { Router } from "express";
import { listProducts } from "../services/products";

export const productsRouter = Router();

productsRouter.get("/", async (_req, res) => {
  res.json(await listProducts());
});
