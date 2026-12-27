import * as z from "zod";
import { DIETS } from "../domain/safety";

export const profileSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.string().max(40)).max(20).default([]),
  city: z.string().max(40).default("Bengaluru"),
  address: z.string().max(200).optional(),
  lat: z.number().min(6).max(37).optional(),
  lng: z.number().min(68).max(98).optional(),
  budget: z.number().int().positive().max(100_000).optional(),
});
