import { Router } from "express";
import { listDistrictsHandler } from "./districts.controller";

export const districtsRouter = Router();

districtsRouter.get("/", listDistrictsHandler);
