"use client";

import type { ToolTrace } from "@/agent/genie";
import type { CartView } from "@/domain/cart";
import type { OrderPreview, OrderView } from "@/domain/orders";

const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
export const statusLabel = (status: string) => status.replace(/_/g, " ").toLowerCase();

function Lines({ items }: { items: { dish_id: string; name: string; quantity: number; unit_price: number }[] }) {
  return (
    <ul className="lines">
      {items.map((i) => (
        <li key={i.dish_id}>
          <span>
            {i.quantity} × {i.name}
          </span>
          <span>₹{i.unit_price * i.quantity}</span>
        </li>
      ))}
    </ul>
  );
}

export function Trace({ tools }: { tools: ToolTrace[] }) {
  if (!tools.length) return null;
  return (
    <details className="trace">
      <summary>
        {tools.length} tool call{tools.length > 1 ? "s" : ""}: {tools.map((t) => t.name).join(" → ")}
      </summary>
      <ol>
        {tools.map((t) => (
          <li key={t.id}>
            <span className={t.ok ? "ok" : "error"}>{t.ok ? "✓" : "✗"}</span> <strong>{t.name}</strong>{" "}
            <code>{JSON.stringify(t.args, (key, v) => (key === "confirmation_id" ? "••••" : v))}</code>
            <br />
            {t.summary}
            {t.ms !== undefined && ` · ${t.ms} ms`}
          </li>
        ))}
      </ol>
    </details>
  );
}

export function PreviewCard({ preview, onAnswer }: { preview: OrderPreview; onAnswer?: (answer: string) => void }) {
  return (
    <div className="card">
      <h2>Order preview · {preview.restaurant_name}</h2>
      <Lines items={preview.items} />
      <div className="row">
        <strong>Total ₹{preview.total}</strong>
        <span className="muted">about {preview.eta_minutes} min</span>
      </div>
      <p className="muted">Deliver to {preview.delivery_address}</p>
      {preview.warnings.map((w) => (
        <p key={w} className="error">
          {w}
        </p>
      ))}
      {onAnswer && (
        <div className="chips">
          <button className="primary" onClick={() => onAnswer("yes")}>
            Yes, place order
          </button>
          <button onClick={() => onAnswer("no")}>No</button>
        </div>
      )}
    </div>
  );
}

export function OrderCard({ order, onCancel }: { order: OrderView; onCancel?: () => void }) {
  const reached = STEPS.indexOf(order.status);
  return (
    <div className="card">
      <h2>{order.restaurant_name}</h2>
      <Lines items={order.items} />
      <div className="row">
        <strong>₹{order.total}</strong>
        <span className="muted">
          {order.status === "CANCELLED" ? "cancelled" : order.status === "DELIVERED" ? "delivered" : `${order.eta_minutes_remaining} min left`}
        </span>
      </div>
      {order.status !== "CANCELLED" && (
        <div className="steps" aria-label={`Status: ${statusLabel(order.status)}`}>
          {STEPS.map((s, i) => (
            <span key={s} className={i <= reached ? "done" : ""}>
              {statusLabel(s)}
            </span>
          ))}
        </div>
      )}
      {onCancel && order.cancellable && <button onClick={onCancel}>Cancel order</button>}
    </div>
  );
}

export function CartPanel({ cart, onQuantity }: { cart: CartView | null; onQuantity: (dishId: string, quantity: number) => void }) {
  return (
    <div className="card" aria-live="polite">
      <h2>Cart {cart?.restaurant_name && `· ${cart.restaurant_name}`}</h2>
      {!cart?.items.length ? (
        <p className="muted">Your cart is empty.</p>
      ) : (
        <>
          <ul className="lines">
            {cart.items.map((i) => (
              <li key={i.dish_id}>
                <span>{i.name}</span>
                <span className="qty">
                  <button aria-label={`One less ${i.name}`} onClick={() => onQuantity(i.dish_id, i.quantity - 1)}>
                    −
                  </button>{" "}
                  {i.quantity}{" "}
                  <button aria-label={`One more ${i.name}`} onClick={() => onQuantity(i.dish_id, i.quantity + 1)}>
                    +
                  </button>
                </span>
              </li>
            ))}
          </ul>
          <div className="row">
            <strong>₹{cart.total}</strong>
            <span className="muted">about {cart.eta_minutes} min</span>
          </div>
          {cart.warnings.map((w) => (
            <p key={w} className="error">
              {w}
            </p>
          ))}
        </>
      )}
    </div>
  );
}
