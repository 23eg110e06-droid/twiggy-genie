"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GenieEvent, UiMessage } from "@/agent/genie";
import type { CartView } from "@/domain/cart";
import type { OrderView } from "@/domain/orders";
import { api } from "./api";
import { CartPanel, OrderCard, PreviewCard, statusLabel, Trace } from "./Cards";
import { useVoice } from "./useVoice";

type Message = UiMessage | { role: "notice"; text: string };

const isActive = (o: OrderView) => o.status !== "DELIVERED" && o.status !== "CANCELLED";

const Bold = ({ text }: { text: string }) =>
  text.split("**").map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part));

export function Chat({ name, city }: { name: string; city: string }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [awaiting, setAwaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState("");
  const [cart, setCart] = useState<CartView | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const statuses = useRef(new Map<string, string>());
  const scroller = useRef<HTMLDivElement>(null);
  const router = useRouter();

  const refresh = useCallback(async () => {
    const [nextCart, { orders: nextOrders }] = await Promise.all([
      api<CartView>("/api/cart"),
      api<{ orders: OrderView[] }>("/api/orders"),
    ]);
    setCart(nextCart);
    setOrders(nextOrders);
  }, []);

  useEffect(() => {
    void api<{ transcript: UiMessage[]; suggestions: string[]; awaitingApproval: boolean }>("/api/chat").then((chat) => {
      setMessages(chat.transcript);
      setSuggestions(chat.suggestions);
      setAwaiting(chat.awaitingApproval);
    });
    api<CartView>("/api/cart").then(setCart);
    api<{ orders: OrderView[] }>("/api/orders").then((r) => setOrders(r.orders));
  }, []);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [messages]);

  // Live tracking: one event stream per unfinished order, pushed into the chat.
  const activeIds = orders.filter(isActive).map((o) => o.order_id).join(",");
  useEffect(() => {
    const sources = activeIds
      .split(",")
      .filter(Boolean)
      .map((id) => {
        const source = new EventSource(`/api/orders/${id}/stream`);
        source.onmessage = (e) => {
          const order = JSON.parse(e.data) as OrderView;
          const before = statuses.current.get(id);
          statuses.current.set(id, order.status);
          if (before && before !== order.status) {
            setMessages((m) => [...m, { role: "notice", text: `${order.restaurant_name}: order ${statusLabel(order.status)}` }]);
          }
          setOrders((list) => list.map((o) => (o.order_id === id ? order : o)));
          if (!isActive(order)) source.close();
        };
        return source;
      });
    return () => sources.forEach((s) => s.close());
  }, [activeIds]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setInput("");
    setAwaiting(false);
    const reply: UiMessage = { role: "assistant", text: "", tools: [] };
    setMessages((m) => [...m, { role: "user", text: message }, reply]);

    let live = reply;
    const update = (patch: Partial<UiMessage>) => {
      const previous = live;
      live = { ...live, ...patch };
      const next = live;
      setMessages((m) => m.map((x) => (x === previous ? next : x)));
    };

    const apply = (event: GenieEvent | { type: "done" }) => {
      if (event.type === "text") update({ text: live.text + event.delta });
      else if (event.type === "tool_call")
        update({ tools: [...live.tools!, { ...event, ok: true, summary: "running…", ms: undefined as unknown as number }] });
      else if (event.type === "tool_result") {
        update({ tools: live.tools!.map((t) => (t.id === event.id ? event : t)) });
        void refresh();
      } else if (event.type === "preview") {
        update({ preview: event.preview });
        setAwaiting(true);
      } else if (event.type === "order") update({ order: event.order });
      else if (event.type === "error") update({ text: `${live.text}\n${event.message}`.trim() });
    };

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });
      if (!response.ok || !response.body) throw new Error((await response.json()).message);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) if (line) apply(JSON.parse(line));
      }
      // A "yes" on an order over the limit leaves it waiting for a second one.
      const state = await api<{ awaitingApproval: boolean; suggestions: string[] }>("/api/chat");
      setAwaiting(state.awaitingApproval);
      setSuggestions(state.suggestions);
      voice.speak(live.text);
    } catch (error) {
      update({ text: (error as Error).message || "Something went wrong." });
    } finally {
      setBusy(false);
      void refresh();
    }
  }

  const voice = useVoice((heard) => void send(heard));

  const changeQuantity = async (dishId: string, quantity: number) => {
    setCart(await api<CartView>("/api/cart", "PATCH", { dish_id: dishId, quantity }));
    setAwaiting(false);
  };

  const cancel = async (orderId: string) => {
    try {
      await api(`/api/orders/${orderId}/cancel`, "POST");
    } catch (error) {
      setMessages((m) => [...m, { role: "notice", text: (error as Error).message }]);
    }
    await refresh();
  };

  const newChat = async () => {
    await api("/api/chat", "DELETE");
    setMessages([]);
    setAwaiting(false);
  };

  const logOut = async () => {
    await api("/api/auth/logout", "POST");
    router.replace("/login");
    router.refresh();
  };

  // Only the most recent preview can still be approved.
  const lastPreview = messages.findLast((m) => m.role === "assistant");

  return (
    <>
      <header className="bar">
        <h1>
          <span>Twiggy</span> Genie
        </h1>
        <span className="muted">
          {name} · {city}
        </span>
        <button onClick={newChat} disabled={busy}>
          New chat
        </button>
        <Link href="/profile">Profile</Link>
        <button onClick={logOut}>Sign out</button>
      </header>
      <div className="layout">
        <section className="chat">
          <div className="messages" ref={scroller} aria-live="polite">
            {!messages.length && <p className="muted">Hi {name.split(" ")[0]}, what would you like to eat? English or Hinglish.</p>}
            {messages.map((m, i) =>
              m.role === "assistant" ? (
                <div key={i} className="msg assistant">
                  <Trace tools={m.tools ?? []} />
                  <div className="bubble">{m.text ? <Bold text={m.text} /> : <span className="muted">Thinking…</span>}</div>
                  {m.preview && !m.order && (
                    <PreviewCard preview={m.preview} onAnswer={awaiting && !busy && m === lastPreview ? send : undefined} />
                  )}
                  {m.order && <OrderCard order={orders.find((o) => o.order_id === m.order!.order_id) ?? m.order} />}
                </div>
              ) : (
                <div key={i} className={`msg ${m.role}`}>
                  {m.text}
                </div>
              ),
            )}
          </div>
          {!busy && !awaiting && (
            <div className="chips suggestions">
              {suggestions.map((s) => (
                <button key={s} onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          )}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void send(input);
            }}
          >
            {voice.supported && (
              <>
                <button type="button" onClick={voice.toggleMic} disabled={busy} aria-pressed={voice.listening}>
                  {voice.listening ? "⏹ Listening" : "🎤"}
                </button>
                <button type="button" onClick={voice.toggleSpeak} aria-pressed={voice.speakReplies} aria-label="Read replies aloud">
                  {voice.speakReplies ? "🔊" : "🔇"}
                </button>
              </>
            )}
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={awaiting ? "Reply yes to order, or ask for a change" : "Something spicy under ₹300…"}
              aria-label="Message"
              maxLength={1000}
            />
            <button className="primary" disabled={busy || !input.trim()}>
              Send
            </button>
          </form>
        </section>
        <aside>
          <CartPanel cart={cart} onQuantity={changeQuantity} />
          {orders.slice(0, 3).map((o) => (
            <OrderCard key={o.order_id} order={o} onCancel={() => cancel(o.order_id)} />
          ))}
        </aside>
      </div>
    </>
  );
}
