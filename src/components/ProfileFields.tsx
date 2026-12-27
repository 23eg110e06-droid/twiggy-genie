"use client";

import { useState } from "react";
import { CITIES } from "@/domain/geo";
import { ALLERGENS, DIETS } from "@/domain/safety";

export interface ProfileValues {
  diet: string;
  allergens: string[];
  city: string;
  address?: string;
  lat?: number;
  lng?: number;
  budget: number;
}

export const emptyProfile: ProfileValues = { diet: "veg", allergens: [], city: "Bengaluru", address: "", budget: 500 };

export function ProfileFields({ value, onChange }: { value: ProfileValues; onChange: (v: ProfileValues) => void }) {
  const set = (patch: Partial<ProfileValues>) => onChange({ ...value, ...patch });
  const known: readonly string[] = ALLERGENS;
  const [other, setOther] = useState(value.allergens.filter((a) => !known.includes(a)).join(", "));
  const [located, setLocated] = useState("");

  const toggle = (allergen: string, on: boolean) =>
    set({ allergens: on ? [...value.allergens, allergen] : value.allergens.filter((a) => a !== allergen) });

  const locate = () =>
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        set({ lat: coords.latitude, lng: coords.longitude });
        setLocated("Using your current location for delivery times.");
      },
      () => setLocated("Location unavailable; using the city centre."),
    );

  return (
    <>
      <label>
        City
        <select value={value.city} onChange={(e) => set({ city: e.target.value, lat: undefined, lng: undefined })}>
          {CITIES.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      </label>
      <label>
        Delivery address
        <input value={value.address ?? ""} maxLength={200} onChange={(e) => set({ address: e.target.value })} />
      </label>
      <div className="row">
        <button type="button" onClick={locate}>
          Use my location
        </button>
        <span className="muted">{located}</span>
      </div>
      <label>
        Diet
        <select value={value.diet} onChange={(e) => set({ diet: e.target.value })}>
          {DIETS.map((d) => (
            <option key={d} value={d}>
              {{ veg: "Vegetarian", jain: "Jain", eggetarian: "Eggetarian", nonveg: "Non-vegetarian" }[d]}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="card checks">
        <legend>Allergies</legend>
        {ALLERGENS.map((a) => (
          <label key={a}>
            <input type="checkbox" checked={value.allergens.includes(a)} onChange={(e) => toggle(a, e.target.checked)} />
            {a.replace("_", " ")}
          </label>
        ))}
        <input
          aria-label="Other allergies, comma separated"
          placeholder="Other allergies, comma separated"
          value={other}
          onChange={(e) => {
            setOther(e.target.value);
            const extra = e.target.value.split(",").map((s) => s.trim()).filter(Boolean);
            set({ allergens: [...value.allergens.filter((a) => known.includes(a)), ...extra] });
          }}
        />
      </fieldset>
      <label>
        Default budget (₹)
        <input type="number" min={1} value={value.budget} onChange={(e) => set({ budget: Number(e.target.value) })} />
      </label>
    </>
  );
}
