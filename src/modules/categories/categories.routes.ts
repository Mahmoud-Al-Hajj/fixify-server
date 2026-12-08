import { Router } from "express";
import { listCategories } from "./categories.controller";

export const categoriesRouter = Router();

categoriesRouter.get("/", listCategories);
