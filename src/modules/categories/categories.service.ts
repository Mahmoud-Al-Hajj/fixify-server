import { listCategories, type Category } from "./categories.model";

export async function getActiveCategories(): Promise<Category[]> {
  return listCategories();
}
