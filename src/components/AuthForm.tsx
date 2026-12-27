"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "./api";
import { emptyProfile, ProfileFields } from "./ProfileFields";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const signup = mode === "signup";
  const router = useRouter();
  const [account, setAccount] = useState({ name: "", email: "", password: "" });
  const [profile, setProfile] = useState(emptyProfile);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { email, password } = account;
      await api(`/api/auth/${mode}`, "POST", signup ? { ...account, profile } : { email, password });
      router.replace("/");
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  const field = (key: keyof typeof account, label: string, type: string) => (
    <label>
      {label}
      <input
        required
        type={type}
        value={account[key]}
        minLength={key === "password" && signup ? 8 : undefined}
        autoComplete={key === "password" ? (signup ? "new-password" : "current-password") : key}
        onChange={(e) => setAccount({ ...account, [key]: e.target.value })}
      />
    </label>
  );

  return (
    <main className="page">
      <h1>{signup ? "Create your Twiggy account" : "Sign in to Twiggy"}</h1>
      <form onSubmit={submit}>
        {signup && field("name", "Name", "text")}
        {field("email", "Email", "email")}
        {field("password", "Password", "password")}
        {signup && <ProfileFields value={profile} onChange={setProfile} />}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={busy}>
          {signup ? "Sign up" : "Sign in"}
        </button>
      </form>
      <p>
        {signup ? <Link href="/login">I already have an account</Link> : <Link href="/signup">Create an account</Link>}
      </p>
    </main>
  );
}
