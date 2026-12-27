import { beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "@/db";
import { addToCart, updateCartItem, viewCart } from "@/domain/cart";
import { searchRestaurants } from "@/domain/catalog";
import { withinHours } from "@/domain/geo";
import { cancelOrder, CONFIRMATION_TTL_MS, placeOrder, previewOrder, trackOrder } from "@/domain/orders";
import { blockedReason, normalizeAllergens } from "@/domain/safety";
import { createTestUser, getUser, signUp, updateProfile, type ProfileInput } from "@/domain/users";

// R001 is in Bengaluru: D0001 veg dosa, D0002 chicken, D0003 upma (gluten, tree_nut). R013 is closed.
let db: Db;
const veg: ProfileInput = { diet: "veg", allergens: [], city: "Bengaluru" };

beforeAll(async () => {
  db = await createDb(process.env.TEST_DATABASE_URL ?? "memory://");
});

const newUser = async (profile: Partial<ProfileInput> = {}) =>
  (await getUser(db, (await createTestUser(db, { ...veg, ...profile })).userId))!;

const code = (c: string) => expect.objectContaining({ code: c });

describe("safety rules", () => {
  const paneer = { name: "Paneer Butter Masala", vegType: "veg" as const, jainFriendly: true, allergens: ["dairy"] };

  it("maps everyday words onto dataset allergens", () => {
    expect(normalizeAllergens(["Peanuts", "tree nuts", "Milk", "prawns"])).toEqual(["dairy", "peanut", "shellfish", "tree_nut"]);
    expect(normalizeAllergens(["nuts"])).toEqual(["peanut", "tree_nut"]);
  });

  it("blocks allergens, including untagged ones named in the dish", () => {
    expect(blockedReason(paneer, { diet: "veg", allergens: ["dairy"] })?.code).toBe("ALLERGEN_BLOCKED");
    const fish = { name: "Fish Fry", vegType: "nonveg" as const, jainFriendly: false, allergens: [] };
    expect(blockedReason(fish, { diet: "nonveg", allergens: ["fish"] })?.code).toBe("ALLERGEN_BLOCKED");
  });

  it("applies each diet", () => {
    const egg = { name: "Egg Biryani", vegType: "egg" as const, jainFriendly: false, allergens: ["egg"] };
    const dosa = { name: "Masala Dosa", vegType: "veg" as const, jainFriendly: false, allergens: [] };
    expect(blockedReason(egg, { diet: "veg", allergens: [] })?.code).toBe("DIET_BLOCKED");
    expect(blockedReason(egg, { diet: "eggetarian", allergens: [] })).toBeNull();
    expect(blockedReason(dosa, { diet: "jain", allergens: [] })?.code).toBe("DIET_BLOCKED");
  });
});

describe("cart", () => {
  it("refuses dishes that break the diet, allergies, or stated restrictions", async () => {
    const user = await newUser({ allergens: ["gluten"] });
    await expect(addToCart(db, user, { dishId: "D0002" })).rejects.toEqual(code("DIET_BLOCKED"));
    await expect(addToCart(db, user, { dishId: "D0003" })).rejects.toEqual(code("ALLERGEN_BLOCKED"));
    const nutFree = await newUser();
    await expect(addToCart(db, nutFree, { dishId: "D0003", excludeAllergens: ["nuts"] })).rejects.toEqual(code("ALLERGEN_BLOCKED"));
  });

  it("refuses closed and out-of-city restaurants", async () => {
    await expect(addToCart(db, await newUser(), { dishId: "D0301" })).rejects.toEqual(code("RESTAURANT_CLOSED"));
    await expect(addToCart(db, await newUser({ city: "Mumbai" }), { dishId: "D0001" })).rejects.toEqual(code("NOT_DELIVERABLE"));
  });

  it("never mixes restaurants, even when adds run in parallel", async () => {
    const user = await newUser();
    const { restaurants } = await searchRestaurants(db, user, { limit: 2 });
    const results = await Promise.allSettled(restaurants.map((r) => addToCart(db, user, { dishId: r.dishes[0].dish_id })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await viewCart(db, user)).items).toHaveLength(1);
  });

  it("removes a line at quantity 0", async () => {
    const user = await newUser();
    await addToCart(db, user, { dishId: "D0001", quantity: 2 });
    expect((await updateCartItem(db, user, "D0001", 0)).items).toEqual([]);
  });

  it("enforces opening hours for real accounts only", async () => {
    const id = await signUp(db, { email: `${Date.now()}@example.com`, password: "password123", name: "A", profile: veg });
    const user = (await getUser(db, id))!;
    const threeAmIst = new Date("2026-12-27T21:30:00Z");
    await expect(addToCart(db, user, { dishId: "D0001" }, threeAmIst)).rejects.toEqual(code("RESTAURANT_CLOSED"));
    await expect(addToCart(db, await newUser(), { dishId: "D0001" }, threeAmIst)).resolves.toBeTruthy();
    expect(withinHours("18:00-02:00", new Date("2026-12-27T19:30:00Z"))).toBe(true);
  });
});

describe("confirmation id", () => {
  async function previewed(profile: Partial<ProfileInput> = {}, quantity = 1) {
    const user = await newUser(profile);
    await addToCart(db, user, { dishId: "D0001", quantity });
    return { user, preview: await previewOrder(db, user) };
  }

  it("rejects a made-up id, another user's id and an expired id", async () => {
    const { user, preview } = await previewed();
    const other = await previewed();
    for (const id of ["cnf_guess", other.preview.confirmation_id]) {
      await expect(placeOrder(db, user, { confirmationId: id })).rejects.toEqual(code("INVALID_CONFIRMATION"));
    }
    const late = new Date(Date.now() + CONFIRMATION_TTL_MS + 1000);
    await expect(placeOrder(db, user, { confirmationId: preview.confirmation_id }, late)).rejects.toEqual(code("INVALID_CONFIRMATION"));
  });

  it("places exactly once, even when called concurrently", async () => {
    const { user, preview } = await previewed();
    const attempt = () => placeOrder(db, user, { confirmationId: preview.confirmation_id });
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await viewCart(db, user)).items).toEqual([]);
  });

  it("is voided by a cart change", async () => {
    const { user, preview } = await previewed();
    await updateCartItem(db, user, "D0001", 3);
    await expect(placeOrder(db, user, { confirmationId: preview.confirmation_id })).rejects.toEqual(code("INVALID_CONFIRMATION"));
  });

  it("does not survive an allergy added after the preview", async () => {
    const user = await newUser();
    await addToCart(db, user, { dishId: "D0003" });
    const preview = await previewOrder(db, user);
    await updateProfile(db, user.id, { ...veg, allergens: ["gluten"] });
    const updated = (await getUser(db, user.id))!;
    await expect(placeOrder(db, updated, { confirmationId: preview.confirmation_id })).rejects.toEqual(code("ALLERGEN_BLOCKED"));
  });

  it("needs the exact total again above ₹2,000, without burning the id", async () => {
    const { user, preview } = await previewed({}, 10);
    expect(preview.requires_high_value_confirmation).toBe(true);
    const confirmationId = preview.confirmation_id;
    await expect(placeOrder(db, user, { confirmationId })).rejects.toEqual(code("HIGH_VALUE_CONFIRMATION_REQUIRED"));
    await expect(placeOrder(db, user, { confirmationId, confirmHighValueTotal: 1 })).rejects.toEqual(
      code("HIGH_VALUE_CONFIRMATION_REQUIRED"),
    );
    await expect(placeOrder(db, user, { confirmationId, confirmHighValueTotal: preview.total })).resolves.toMatchObject({
      status: "PLACED",
      total: 3430,
    });
  });

  it("refuses to preview above a limit the user stated", async () => {
    const user = await newUser();
    await addToCart(db, user, { dishId: "D0001" });
    await expect(previewOrder(db, user, { maxTotal: 300 })).rejects.toEqual(code("OVER_MAX_TOTAL"));
    await expect(previewOrder(db, user)).rejects.toEqual(code("OVER_MAX_TOTAL"));
  });
});

describe("order lifecycle", () => {
  it("advances over time and only cancels early", async () => {
    const user = await newUser();
    await addToCart(db, user, { dishId: "D0001" });
    const start = new Date();
    const { confirmation_id } = await previewOrder(db, user, {}, start);
    const order = await placeOrder(db, user, { confirmationId: confirmation_id }, start);
    const after = (s: number) => new Date(start.getTime() + s * 1000);

    expect((await trackOrder(db, user, order.order_id, after(31))).status).toBe("ACCEPTED");
    expect((await trackOrder(db, user, order.order_id, after(91))).status).toBe("PREPARING");
    await expect(cancelOrder(db, user, order.order_id, after(91))).rejects.toEqual(code("CANNOT_CANCEL"));
    expect((await trackOrder(db, user, order.order_id, after(3600))).status).toBe("DELIVERED");
    expect((await cancelOrder(db, user, order.order_id, after(40))).status).toBe("CANCELLED");
    await expect(trackOrder(db, await newUser(), order.order_id)).rejects.toEqual(code("ORDER_NOT_FOUND"));
  });
});

describe("search", () => {
  it("returns only safe, open, fast enough dishes", async () => {
    const user = await newUser({ allergens: ["peanut"] });
    const result = await searchRestaurants(db, user, { minSpice: 3, maxPrice: 300, maxEtaMinutes: 30, limit: 10 });
    expect(result.restaurants.length).toBeGreaterThan(0);
    for (const dish of result.restaurants.flatMap((r) => r.dishes)) {
      expect(dish).toMatchObject({ veg_type: "veg" });
      expect(dish.allergens).not.toContain("peanut");
      expect(dish.spice_level).toBeGreaterThanOrEqual(3);
      expect(dish.price).toBeLessThanOrEqual(300);
      expect(dish.eta_minutes).toBeLessThanOrEqual(30);
    }
  });

  it("explains an empty result caused by an allergy", async () => {
    const user = await newUser({ diet: "nonveg", allergens: ["shellfish"], city: "Chennai" });
    const result = await searchRestaurants(db, user, { query: "prawn curry" });
    expect(result.restaurants).toEqual([]);
    expect(result.hidden_for_safety).toBeGreaterThan(0);
  });
});
