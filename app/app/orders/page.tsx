"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { branding } from "@/lib/branding";
import { rotuloDoContato } from "@/lib/contacts/rotulo-do-contato";

import OrderAlert from "./OrderAlert";
import {
  elapsedSince,
  modifierLabel,
  orderPresentation,
  sortOrdersByAge,
} from "./order-presentation";

type FoodStatus =
  "new" | "accepted" | "preparing" | "ready" | "out_for_delivery" | "completed" | "cancelled";

type OrderItem = {
  id: string;
  product_id: string | null;
  product_name_snapshot: string;
  unit_price_cents: number;
  quantity: number;
  line_total_cents: number;
  selected_modifiers: Array<{
    id?: string;
    name?: string;
    group_name?: string;
    price_delta_cents?: number;
    priceDeltaCents?: number;
  }>;
  added_via_recommendation: boolean;
  recommendation_rule_id: string | null;
};

type Contact = {
  id: string;
  name: string | null;
  display_name: string | null;
  phone_number: string | null;
};

type Order = {
  id: string;
  external_id: string;
  status: string;
  food_status: FoodStatus | null;
  food_status_updated_at: string | null;
  total_cents: number;
  currency: string;
  payment_method: string | null;
  payload: {
    [key: string]: unknown;
    source?: string;
    created_by?: string;
    fulfillment?: "entrega" | "retirada";
    address_notes?: string;
  };
  ordered_at: string;
  contact_id: string | null;
  contacts: Contact | null;
  food_order_items: OrderItem[];
};

type Column = {
  key: string;
  title: string;
  statuses: FoodStatus[];
};

const COLUMNS: Column[] = [
  {
    key: "new",
    title: "Novos",
    statuses: ["new", "accepted"],
  },
  {
    key: "preparing",
    title: "Em preparo",
    statuses: ["preparing"],
  },
  {
    key: "ready",
    title: "Prontos / Entrega",
    statuses: ["ready", "out_for_delivery"],
  },
  {
    key: "completed",
    title: "Finalizados",
    statuses: ["completed", "cancelled"],
  },
];

function money(cents: number) {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(cents / 100);
}

function time(value: string) {
  return new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function statusLabel(status: FoodStatus) {
  const labels: Record<FoodStatus, string> = {
    new: "Novo",
    accepted: "Aceito",
    preparing: "Em preparo",
    ready: "Pronto",
    out_for_delivery: "Saiu para entrega",
    completed: "Concluído",
    cancelled: "Cancelado",
  };

  return labels[status];
}

function nextAction(order: Order): {
  label: string;
  status: FoodStatus;
} | null {
  const status = order.food_status ?? "new";
  const fulfillment = order.payload?.fulfillment ?? "retirada";

  if (status === "new") {
    return { label: "Aceitar pedido", status: "accepted" };
  }

  if (status === "accepted") {
    return { label: "Iniciar preparo", status: "preparing" };
  }

  if (status === "preparing") {
    return { label: "Marcar como pronto", status: "ready" };
  }

  if (status === "ready") {
    if (fulfillment === "entrega") {
      return {
        label: "Saiu para entrega",
        status: "out_for_delivery",
      };
    }

    return {
      label: "Concluir retirada",
      status: "completed",
    };
  }

  if (status === "out_for_delivery") {
    return {
      label: "Concluir pedido",
      status: "completed",
    };
  }

  return null;
}

export default function OrdersPage() {
  const appName = branding().name;
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());

  const knownNewOrders = useRef<Set<string>>(new Set());
  const firstLoad = useRef(true);

  const loadOrders = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/orders?limit=150", {
        cache: "no-store",
      });

      if (!response.ok) {
        throw new Error("Não foi possível carregar os pedidos.");
      }

      const body = await response.json();
      const nextOrders: Order[] = body.data ?? [];

      const currentNewIds = new Set(
        nextOrders
          .filter((order) => (order.food_status ?? "new") === "new")
          .map((order) => order.id),
      );

      if (!firstLoad.current) {
        const hasNewOrder = [...currentNewIds].some((id) => !knownNewOrders.current.has(id));

        if (hasNewOrder && typeof window !== "undefined") {
          document.title = `🔔 Novo pedido | ${appName}`;

          setTimeout(() => {
            document.title = `Pedidos | ${appName}`;
          }, 10000);
        }
      }

      knownNewOrders.current = currentNewIds;
      firstLoad.current = false;

      setOrders(nextOrders);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao carregar pedidos.");
    } finally {
      setLoading(false);
    }
  }, [appName]);

  useEffect(() => {
    void loadOrders();

    const interval = window.setInterval(() => {
      void loadOrders();
    }, 5000);

    return () => window.clearInterval(interval);
  }, [loadOrders]);

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, []);

  async function moveOrder(order: Order, status: FoodStatus) {
    setUpdatingIds((current) => new Set(current).add(order.id));

    try {
      const response = await fetch(`/api/v1/orders/${order.id}/status`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status }),
      });

      const body = await response.json();

      if (!response.ok) {
        throw new Error(body?.error?.message ?? "Não foi possível atualizar o pedido.");
      }

      await loadOrders();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Erro ao atualizar pedido.");
    } finally {
      setUpdatingIds((current) => {
        const next = new Set(current);
        next.delete(order.id);
        return next;
      });
    }
  }

  const ordersByColumn = useMemo(() => {
    return COLUMNS.map((column) => ({
      ...column,
      orders:
        column.key === "completed"
          ? orders.filter((order) => column.statuses.includes(order.food_status ?? "new"))
          : sortOrdersByAge(
              orders.filter((order) => column.statuses.includes(order.food_status ?? "new")),
            ),
    }));
  }, [orders]);

  const newCount = orders.filter((order) => (order.food_status ?? "new") === "new").length;

  const preparingCount = orders.filter((order) =>
    ["accepted", "preparing"].includes(order.food_status ?? "new"),
  ).length;

  const readyCount = orders.filter((order) =>
    ["ready", "out_for_delivery"].includes(order.food_status ?? "new"),
  ).length;

  const todayRevenue = orders
    .filter((order) => {
      const ordered = new Date(order.ordered_at);
      const today = new Date();

      return (
        ordered.getDate() === today.getDate() &&
        ordered.getMonth() === today.getMonth() &&
        ordered.getFullYear() === today.getFullYear() &&
        order.food_status !== "cancelled"
      );
    })
    .reduce((sum, order) => sum + order.total_cents, 0);

  if (loading) {
    return (
      <div className="p-6">
        <div className="rounded-xl border bg-card p-8 text-sm text-muted-foreground">
          Carregando central de pedidos...
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6">
      <OrderAlert newCount={newCount} />
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">Pedidos</h1>

            {newCount > 0 ? (
              <span className="rounded-full bg-red-500 px-2.5 py-1 text-xs font-semibold text-white">
                {newCount} novo{newCount > 1 ? "s" : ""}
              </span>
            ) : null}
          </div>

          <p className="mt-1 text-sm text-muted-foreground">
            Central operacional do restaurante em tempo real.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadOrders()}
          className="rounded-lg border bg-background px-4 py-2 text-sm font-medium hover:bg-muted"
        >
          Atualizar agora
        </button>
      </header>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-xl border bg-card p-4">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Novos
          </div>
          <div className="mt-2 text-3xl font-semibold">{newCount}</div>
        </div>

        <div className="rounded-xl border bg-card p-4">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Em produção
          </div>
          <div className="mt-2 text-3xl font-semibold">{preparingCount}</div>
        </div>

        <div className="rounded-xl border bg-card p-4">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Prontos / entrega
          </div>
          <div className="mt-2 text-3xl font-semibold">{readyCount}</div>
        </div>

        <div className="rounded-xl border bg-card p-4">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Faturamento hoje
          </div>
          <div className="mt-2 text-3xl font-semibold">{money(todayRevenue)}</div>
        </div>
      </section>

      {error ? (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error}
        </div>
      ) : null}

      <section className="grid min-w-[1000px] grid-cols-4 gap-4 overflow-x-auto pb-4">
        {ordersByColumn.map((column) => (
          <div key={column.key} className="bg-muted/30 min-h-[520px] rounded-2xl border p-3">
            <div className="mb-3 flex items-center justify-between px-1">
              <h2 className="font-semibold">{column.title}</h2>

              <span className="rounded-full bg-background px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {column.orders.length}
              </span>
            </div>

            <div className="space-y-3">
              {column.orders.length === 0 ? (
                <div className="bg-background/50 rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
                  Nenhum pedido aqui.
                </div>
              ) : (
                column.orders.map((order) => {
                  const status = order.food_status ?? "new";
                  const action = nextAction(order);
                  const customer = rotuloDoContato(order.contacts);
                  const presentation = orderPresentation(order);
                  const fulfillment = presentation.fulfillment;

                  return (
                    <article
                      key={order.id}
                      className={
                        status === "new"
                          ? "rounded-xl border-2 border-red-400 bg-card p-4 shadow-sm"
                          : "rounded-xl border bg-card p-4 shadow-sm"
                      }
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-muted-foreground">
                            <span className="rounded bg-muted px-2 py-0.5 font-semibold text-foreground">
                              Pedido {presentation.orderNumber}
                            </span>
                            <span>Recebido às {time(order.ordered_at)}</span>
                            <span className="font-semibold text-amber-700">
                              {elapsedSince(order.ordered_at, now)}
                            </span>
                          </div>

                          <div className="mt-1 font-semibold">{customer}</div>
                          {order.payload?.source ? (
                            <div className="mt-1 text-xs text-muted-foreground">
                              {order.payload.source === "whatsapp"
                                ? `WhatsApp${order.payload.created_by === "sarah" ? " · Sarah" : ""}`
                                : order.payload.source}
                            </div>
                          ) : null}
                        </div>

                        <span className="rounded-full bg-muted px-2 py-1 text-[11px] font-semibold">
                          {statusLabel(status)}
                        </span>
                      </div>

                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <span
                          className={
                            fulfillment === "delivery"
                              ? "rounded-md border border-orange-300 bg-orange-100 px-3 py-1.5 text-sm font-bold text-orange-900"
                              : fulfillment === "pickup"
                                ? "rounded-md border border-sky-300 bg-sky-100 px-3 py-1.5 text-sm font-bold text-sky-900"
                                : "rounded-md border px-3 py-1.5 text-sm font-semibold text-muted-foreground"
                          }
                        >
                          {fulfillment === "delivery"
                            ? "🛵 DELIVERY"
                            : fulfillment === "pickup"
                              ? "🏪 RETIRADA"
                              : "Entrega/retirada não informada"}
                        </span>
                        <span className="rounded-md border px-2.5 py-1 text-xs font-medium">
                          Pagamento: {presentation.paymentMethodLabel ?? "Não informado"}
                        </span>
                        <span className="bg-muted/50 rounded-md border px-2.5 py-1 text-xs">
                          {presentation.paymentStatusLabel}
                        </span>
                      </div>

                      <div className="my-4 border-t" />

                      <div className="space-y-3">
                        {order.food_order_items.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-start justify-between gap-3 text-sm"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="font-medium">
                                {item.quantity}x {item.product_name_snapshot}
                              </div>

                              {item.added_via_recommendation ? (
                                <span className="mt-1 inline-flex rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                                  + Ticket médio
                                </span>
                              ) : null}

                              {Array.isArray(item.selected_modifiers) &&
                              item.selected_modifiers.length > 0 ? (
                                <div className="mt-1 text-xs text-muted-foreground">
                                  {item.selected_modifiers.map(modifierLabel).join(", ")}
                                </div>
                              ) : null}
                              {presentation.itemNotes[item.id]?.map((note) => (
                                <div key={note} className="mt-1 text-xs text-amber-800">
                                  Observação: {note}
                                </div>
                              ))}
                            </div>

                            <div className="whitespace-nowrap text-sm font-medium">
                              {money(item.line_total_cents)}
                            </div>
                          </div>
                        ))}
                      </div>

                      {fulfillment === "delivery" ? (
                        <>
                          <div className="my-4 border-t" />

                          <div className="text-xs">
                            <div className="font-semibold">
                              Endereço de entrega · complemento · referência
                            </div>
                            <div className="mt-1 space-y-0.5 text-muted-foreground">
                              {presentation.addressLines.length > 0 ? (
                                presentation.addressLines.map((line) => (
                                  <div key={line}>{line}</div>
                                ))
                              ) : (
                                <div>Endereço não informado.</div>
                              )}
                            </div>
                          </div>
                        </>
                      ) : null}

                      {presentation.orderNotes.length > 0 ? (
                        <div className="mt-3 rounded-lg bg-amber-50 p-3 text-xs text-amber-950">
                          <div className="font-semibold">Observações do consumidor</div>
                          {presentation.orderNotes.map((note) => (
                            <div key={note} className="mt-1">
                              {note}
                            </div>
                          ))}
                        </div>
                      ) : null}

                      <div className="my-4 border-t" />

                      <div className="space-y-1.5 text-sm">
                        <div className="flex items-center justify-between text-muted-foreground">
                          <span>Subtotal</span>
                          <span>{money(presentation.subtotalCents)}</span>
                        </div>
                        <div className="flex items-center justify-between text-muted-foreground">
                          <span>Taxa de entrega</span>
                          <span>
                            {presentation.deliveryFeeCents === null
                              ? fulfillment === "delivery"
                                ? "Não informada"
                                : "—"
                              : money(presentation.deliveryFeeCents)}
                          </span>
                        </div>
                        {presentation.discountCents !== null ? (
                          <div className="flex items-center justify-between text-emerald-700">
                            <span>Desconto</span>
                            <span>−{money(presentation.discountCents)}</span>
                          </div>
                        ) : null}
                        {presentation.cashChangeNeeded === false ? (
                          <div className="flex items-center justify-between text-muted-foreground">
                            <span>Troco</span>
                            <span>Não precisa</span>
                          </div>
                        ) : presentation.cashChangeCents !== null ? (
                          <div className="flex items-center justify-between text-muted-foreground">
                            <span>Troco para</span>
                            <span>{money(presentation.cashChangeCents)}</span>
                          </div>
                        ) : presentation.cashChangeNeeded === true ? (
                          <div className="rounded bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900">
                            Valor do troco não informado
                          </div>
                        ) : presentation.cashChangeNeedsClarification ? (
                          <div className="rounded bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900">
                            Troco não informado
                          </div>
                        ) : null}
                      </div>

                      <div className="mt-2 flex items-center justify-between border-t pt-2">
                        <span className="text-sm font-medium">Total</span>

                        <span className="text-lg font-semibold">
                          {money(presentation.totalCents)}
                        </span>
                      </div>

                      {action ? (
                        <button
                          type="button"
                          disabled={updatingIds.has(order.id)}
                          onClick={() => void moveOrder(order, action.status)}
                          className="mt-4 w-full rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {updatingIds.has(order.id) ? "Atualizando..." : action.label}
                        </button>
                      ) : null}

                      {!["completed", "cancelled"].includes(status) ? (
                        <button
                          type="button"
                          disabled={updatingIds.has(order.id)}
                          onClick={() => {
                            if (window.confirm("Cancelar este pedido?")) {
                              void moveOrder(order, "cancelled");
                            }
                          }}
                          className="mt-2 w-full rounded-lg px-4 py-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          Cancelar pedido
                        </button>
                      ) : null}
                    </article>
                  );
                })
              )}
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
