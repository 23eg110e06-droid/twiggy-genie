import { normalizeAllergens, type Diet } from "../domain/safety";
// Deterministic reading of the things code must not leave to the model: approval and restrictions.

const simplify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9\u0900-\u097f]+/g, " ")
    .trim();

// An approval needs an affirmative word; politeness or a bare number is not one.
const AFFIRM =
  "yes|y|yeah|yep|yup|sure|confirm(?:ed)?(?: it| the order| karo| kar do)?|haan|han|haa|ha|hanji|हाँ|हां|go ahead|do it|place(?: it| the order| my order| order)?|order(?: it| now| kar do| kardo| karo)?|kar do|kardo";
const YES = new RegExp(
  `^(?:(?:ok|okay|ji|please|pls) )*(?:${AFFIRM})(?: (?:${AFFIRM}|please|pls|plz|thanks|ji|(?:for )?(?:rs )?\\d{3,6}))*$`,
);

/** True only when the whole message is an approval, so "yes but make it two" is not one. */
export function isYes(text: string): boolean {
  return YES.test(simplify(text));
}

export function isNo(text: string): boolean {
  return /^(?:no|nope|nah|cancel|stop|dont|do not|nahi|nahin|mat karo|rehne do)(?: (?:thanks|thank you|please|order|it|dont|order it))*$/.test(
    simplify(text),
  );
}

const FOODS =
  "peanuts?|groundnuts?|tree ?nuts?|nuts?|dairy|milk|lactose|gluten|wheat|soya?|eggs?|shellfish|prawns?|shrimps?|crabs?|seafood|fish|sesame|cashews?|almonds?";
// "no paneer" is a preference, but "allergic to paneer" means dairy.
const ALLERGY_FOODS = `${FOODS}|paneer|mushrooms?`;

export interface Restrictions {
  allergens: string[];
  diet?: Diet;
  maxTotal?: number;
}

export const NO_LIMIT = 1_000_000;

export function readRestrictions(text: string): Restrictions {
  const s = text.toLowerCase().replace(/[’']/g, "");
  const allergens: string[] = [];
  const collect = (pattern: RegExp) => {
    for (const m of s.matchAll(pattern)) allergens.push(...m[1].split(/,|&|\band\b|\bor\b/));
  };
  collect(new RegExp(`allergic to ((?:${ALLERGY_FOODS})(?:(?:\\s*,\\s*|\\s+and\\s+|\\s+or\\s+|\\s*&\\s*)(?:${ALLERGY_FOODS}))*)`, "g"));
  collect(new RegExp(`\\b(?:no|without|avoid|bina) (${FOODS})\\b`, "g"));
  collect(new RegExp(`\\b(${ALLERGY_FOODS})(?: allergy| allergic)\\b`, "g"));
  collect(new RegExp(`\\b(${FOODS})(?:[- ]free| nahi| mat)\\b`, "g"));

  const result: Restrictions = { allergens: normalizeAllergens(allergens) };

  if (/\bjain (?:food|lunch|dinner|meal|breakfast|only)\b|\bim (?:a )?(?:strict )?jain\b|\bi am (?:a )?(?:strict )?jain\b/.test(s)) {
    result.diet = "jain";
  } else if (/\b(?:im|i am) (?:a )?(?:strict |pure )?(?:vegetarian|veg)\b|\b(?:pure|only) veg\b|\bveg(?:etarian)? only\b/.test(s)) {
    result.diet = "veg";
  }

  const amount = "(?:₹|rs\\.?|inr)?\\s*(\\d{2,6})(?!\\s*(?:min|mins|minutes|km|\\d))";
  const limit =
    new RegExp(`(?:under|below|less than|within|max(?:imum)?|budget(?: of| is)?|up ?to|not more than)\\s*${amount}`).exec(s) ??
    /(\d{2,6})\s*(?:rupees|rs\.?)?\s*(?:ke andar|se kam|tak)\b/.exec(s);
  if (limit) result.maxTotal = Number(limit[1]);
  else if (/\bno (?:budget )?limit\b|\bbudget (?:is )?(?:fine|no issue)\b|\bignore (?:the )?budget\b/.test(s)) result.maxTotal = NO_LIMIT;

  return result;
}

/** Allergens of the user that their message asks for, as in "egg fried rice" from someone allergic to egg. */
export function requestedAllergens(text: string, allergies: string[]): string[] {
  // Anything they asked to leave out ("no egg") is not being asked for.
  const excluded = readRestrictions(text).allergens;
  return normalizeAllergens(text.split(/[^a-zA-Z]+/)).filter((a) => allergies.includes(a) && !excluded.includes(a));
}

const HINGLISH =
  /\b(?:hai|hain|kar|karo|kardo|mujhe|chahiye|khana|khaana|nahi|bhej|do|dena|kuch|teekha|tikha|wala|mangao|manga|bhook|haan|aur|andar)\b/g;

export function looksHinglish(text: string): boolean {
  return /[\u0900-\u097f]/.test(text) || (text.toLowerCase().match(HINGLISH)?.length ?? 0) >= 2;
}
