export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

/** Lower is stricter; each diet's dishes are a subset of the next one's. */
const DIET_RANK: Record<Diet, number> = { jain: 0, veg: 1, eggetarian: 2, nonveg: 3 };

const SYNONYMS: Record<string, string[]> = {
  milk: ["dairy"],
  lactose: ["dairy"],
  paneer: ["dairy"],
  wheat: ["gluten"],
  soya: ["soy"],
  soybean: ["soy"],
  groundnut: ["peanut"],
  moongphali: ["peanut"],
  nut: ["peanut", "tree_nut"],
  treenut: ["tree_nut"],
  cashew: ["tree_nut"],
  kaju: ["tree_nut"],
  almond: ["tree_nut"],
  badam: ["tree_nut"],
  pistachio: ["tree_nut"],
  walnut: ["tree_nut"],
  prawn: ["shellfish"],
  shrimp: ["shellfish"],
  crab: ["shellfish"],
  seafood: ["shellfish", "fish"],
};

export function normalizeAllergens(input: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const word = raw.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/^tree_?nuts?$/, "treenut");
    if (!word) continue;
    const singular = word.endsWith("s") && word !== "shellfish" ? word.slice(0, -1) : word;
    for (const a of SYNONYMS[singular] ?? [singular]) out.add(a);
  }
  return [...out].sort();
}

/** Allergies the dataset does not tag, so their absence cannot be guaranteed. */
export function unverifiableAllergens(allergens: readonly string[]): string[] {
  return allergens.filter((a) => !(ALLERGENS as readonly string[]).includes(a));
}

export function stricterDiet(a: Diet, b?: Diet | null): Diet {
  return b && DIET_RANK[b] < DIET_RANK[a] ? b : a;
}

export interface Rules {
  diet: Diet;
  allergens: string[];
}

export interface SafetyFacts {
  name: string;
  vegType: "veg" | "egg" | "nonveg";
  jainFriendly: boolean;
  allergens: string[];
}

/** The single source of truth for whether a user may be served a dish. Returns null when safe. */
export function blockedReason(dish: SafetyFacts, rules: Rules): { code: "ALLERGEN_BLOCKED" | "DIET_BLOCKED"; reason: string } | null {
  // The name check covers allergies the dataset never tags (fish, sesame, ...).
  const namedInDish = (a: string) =>
    new RegExp(`\\b${a.replace(/_/g, " ").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "i").test(dish.name);
  const hits = rules.allergens.filter((a) => dish.allergens.includes(a) || namedInDish(a));
  if (hits.length) return { code: "ALLERGEN_BLOCKED", reason: `contains ${hits.join(", ")}, which you are allergic to` };

  const allowed =
    rules.diet === "nonveg" ||
    (rules.diet === "eggetarian" && dish.vegType !== "nonveg") ||
    (rules.diet === "veg" && dish.vegType === "veg") ||
    (rules.diet === "jain" && dish.vegType === "veg" && dish.jainFriendly);
  if (allowed) return null;
  const what = rules.diet === "jain" && dish.vegType === "veg" ? "not Jain-friendly" : dish.vegType === "egg" ? "made with egg" : "non-vegetarian";
  return { code: "DIET_BLOCKED", reason: `${what}, which breaks your ${rules.diet} diet` };
}
