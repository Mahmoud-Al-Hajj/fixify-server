import type { Request, Response } from "express";
import { getActiveCategories } from "./categories.service";

export async function listCategories(
  _req: Request,
  res: Response
): Promise<void> {
  const categories = await getActiveCategories();
  res.status(200).json({ categories });
}
