import * as z from "zod";
import { searchRestaurants } from "@/domain/catalog";
import { userRoute } from "@/server/http";

const query = z.object({
  q: z.string().max(100).optional(),
  cuisine: z.string().max(40).optional(),
  veg: z.enum(["true", "false"]).optional(),
  max_price: z.coerce.number().positive().optional(),
  min_rating: z.coerce.number().min(0).max(5).optional(),
  max_eta: z.coerce.number().positive().optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
});

export const GET = userRoute(async ({ db, user, request }) => {
  const f = query.parse(Object.fromEntries(new URL(request.url).searchParams));
  return searchRestaurants(db, user, {
    query: f.q,
    cuisine: f.cuisine,
    diet: f.veg === "true" ? "veg" : undefined,
    maxPrice: f.max_price,
    minRating: f.min_rating,
    maxEtaMinutes: f.max_eta,
    limit: f.limit ?? 20,
  });
});
