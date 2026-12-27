"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { api } from "./api";
import { ProfileFields, type ProfileValues } from "./ProfileFields";

const subscribe = () => () => {};

export function ProfileEditor({ initial }: { initial: ProfileValues }) {
  const [profile, setProfile] = useState(initial);
  const [status, setStatus] = useState("");
  const [token, setToken] = useState("");
  const origin = useSyncExternalStore(subscribe, () => window.location.origin, () => "");

  const act = async (work: () => Promise<string>) => {
    try {
      setStatus(await work());
    } catch (err) {
      setStatus((err as Error).message);
    }
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void act(async () => {
      await api("/api/profile", "PUT", profile);
      return "Saved.";
    });
  };

  const url = `${origin}/mcp`;
  const shown = token || "<your token>";

  return (
    <main className="page">
      <p>
        <Link href="/">← Back to Genie</Link>
      </p>
      <h1>Your profile</h1>
      <form onSubmit={save}>
        <ProfileFields value={profile} onChange={setProfile} />
        <button className="primary">Save</button>
      </form>
      <p role="status">{status}</p>

      <section className="card">
        <h2>Connect another assistant (MCP)</h2>
        <p className="muted">A token lets Claude, Cursor or the MCP Inspector order as you. It is shown only once.</p>
        <div className="chips">
          <button
            onClick={() =>
              act(async () => {
                setToken((await api<{ token: string }>("/api/tokens", "POST")).token);
                return "Token created. Copy it now.";
              })
            }
          >
            Create token
          </button>
          <button
            onClick={() =>
              act(async () => {
                await api("/api/tokens", "DELETE");
                setToken("");
                return "All tokens revoked.";
              })
            }
          >
            Revoke all
          </button>
        </div>
        {token && <pre>{token}</pre>}
        <h3>Claude Desktop</h3>
        <pre>
          {JSON.stringify(
            { mcpServers: { twiggy: { command: "npx", args: ["-y", "mcp-remote", url, "--header", `Authorization: Bearer ${shown}`] } } },
            null,
            2,
          )}
        </pre>
        <h3>Cursor</h3>
        <pre>{JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${shown}` } } } }, null, 2)}</pre>
      </section>
    </main>
  );
}
