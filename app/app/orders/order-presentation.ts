type JsonRecord = Record<string, unknown>;

export type OrderPresentationInput = {
  id: string;
  external_id: string;
  ordered_at: string;
  total_cents: number;
  payment_method: string | null;
  payload: JsonRecord | null;
  food_order_items: ReadonlyArray<{
    id: string;
    product_id: string | null;
    product_name_snapshot: string;
    line_total_cents: number;
  }>;
};

export type OrderPresentation = {
  orderNumber: string;
  fulfillment: "delivery" | "pickup" | null;
  addressLines: string[];
  orderNotes: string[];
  itemNotes: Record<string, string[]>;
  subtotalCents: number;
  deliveryFeeCents: number | null;
  discountCents: number | null;
  totalCents: number;
  paymentMethodLabel: string | null;
  paymentStatusLabel: string;
  cashChangeCents: number | null;
  cashChangeNeeded: boolean | null;
  cashChangeNeedsClarification: boolean;
};

export type OrderModifier = {
  name?: string;
  price_delta_cents?: number;
  priceDeltaCents?: number;
};

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function readText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function readCents(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function readStringList(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const text = readText(entry);
    return text ? [text] : [];
  });
}

function displayOrderNumber(externalId: string, id: string): string {
  const source = (externalId || id).trim();
  const suffix = source.slice(-8).toUpperCase();
  return `#${suffix || id.slice(-8).toUpperCase()}`;
}

function parseAddressValue(value: unknown): JsonRecord | string | null {
  if (typeof value === "string") {
    const raw = value.trim();
    const prefix = "FOOD_DELIVERY_V1:";
    if (raw.startsWith(prefix)) {
      try {
        return asRecord(JSON.parse(raw.slice(prefix.length))) ?? raw;
      } catch {
        return raw;
      }
    }
    return raw || null;
  }
  return asRecord(value);
}

function addressLines(
  payload: JsonRecord,
  fulfillment: OrderPresentation["fulfillment"],
): string[] {
  if (fulfillment !== "delivery") return [];

  const rawAddress = payload.delivery_address ?? payload.address ?? payload.address_notes;
  const parsedAddress = parseAddressValue(rawAddress);
  const lines: string[] = [];
  const pushUnique = (value: unknown) => {
    const text = readText(value);
    if (!text) return;
    const normalized = text.toLocaleLowerCase("pt-BR");
    if (
      lines.some((line) => {
        const existing = line.toLocaleLowerCase("pt-BR");
        return existing === normalized || existing.includes(normalized);
      })
    )
      return;
    lines.push(text);
  };

  if (typeof parsedAddress === "string") {
    pushUnique(parsedAddress);
  } else if (parsedAddress) {
    const street = readText(parsedAddress.street ?? parsedAddress.logradouro);
    const number = readText(parsedAddress.number ?? parsedAddress.numero);
    const line = [street, number].filter(Boolean).join(", ");
    pushUnique(parsedAddress.address_line ?? parsedAddress.line1 ?? line);
    pushUnique(parsedAddress.complement ?? parsedAddress.complemento);
    pushUnique(parsedAddress.reference ?? parsedAddress.referencia);
    pushUnique(parsedAddress.notes ?? parsedAddress.observations);
    pushUnique(parsedAddress.neighborhood ?? parsedAddress.bairro);
    pushUnique(parsedAddress.city ?? parsedAddress.cidade);
    pushUnique(parsedAddress.state ?? parsedAddress.uf);
    pushUnique(parsedAddress.postal_code ?? parsedAddress.cep);
  }

  pushUnique(payload.address_complement ?? payload.complement);
  pushUnique(payload.address_reference ?? payload.reference);
  pushUnique(payload.delivery_neighborhood);
  pushUnique(payload.delivery_city);
  pushUnique(payload.delivery_postal_code);
  return lines;
}

function paymentMethodLabel(value: unknown): string | null {
  const method = readText(value)?.toLocaleLowerCase("pt-BR");
  if (!method) return null;
  const labels: Record<string, string> = {
    pix: "Pix",
    cash: "Dinheiro",
    dinheiro: "Dinheiro",
    credit_card: "Crédito",
    debit_card: "Débito",
    cartao: "Cartão",
    cartão: "Cartão",
  };
  return labels[method] ?? readText(value);
}

function paymentStatusLabel(payload: JsonRecord): string {
  const status = readText(payload.payment_status)?.toLocaleLowerCase("pt-BR");
  if (
    payload.payment_recorded === true ||
    ["paid", "received", "collected", "confirmed"].includes(status ?? "")
  ) {
    return "Pago / recebido";
  }
  if (payload.payment_recorded === false || status === "not_collected") {
    return "Aguardando recebimento";
  }
  if (["pending", "awaiting_payment"].includes(status ?? "")) return "Pendente";
  if (["failed", "rejected"].includes(status ?? "")) return "Falhou";
  if (status === "refunded") return "Estornado";
  return "Não informado";
}

function matchingPayloadItemNotes(
  payload: JsonRecord,
  item: OrderPresentationInput["food_order_items"][number],
): string[] {
  if (!Array.isArray(payload.items)) return [];
  const entries = payload.items
    .map(asRecord)
    .filter((entry): entry is JsonRecord => entry !== null);
  const byId = item.product_id
    ? entries.find((entry) => readText(entry.product_id ?? entry.productId) === item.product_id)
    : undefined;
  const byName = entries.find((entry) => {
    const name = readText(entry.name ?? entry.product_name_snapshot ?? entry.productName);
    return (
      name?.toLocaleLowerCase("pt-BR") === item.product_name_snapshot.toLocaleLowerCase("pt-BR")
    );
  });
  const match = byId ?? byName;
  return match ? readStringList(match.notes ?? match.observations) : [];
}

export function orderPresentation(order: OrderPresentationInput): OrderPresentation {
  const payload = order.payload ?? {};
  const fulfillmentValue = readText(payload.fulfillment)?.toLocaleLowerCase("pt-BR");
  const fulfillment: OrderPresentation["fulfillment"] =
    fulfillmentValue === "delivery" || fulfillmentValue === "entrega"
      ? "delivery"
      : fulfillmentValue === "pickup" || fulfillmentValue === "retirada"
        ? "pickup"
        : null;

  const itemNotes: Record<string, string[]> = {};
  for (const item of order.food_order_items) {
    const notes = matchingPayloadItemNotes(payload, item);
    if (notes.length > 0) itemNotes[item.id] = notes;
  }

  const subtotalCents =
    readCents(payload.subtotal_cents) ??
    order.food_order_items.reduce((sum, item) => sum + Math.max(0, item.line_total_cents), 0);
  const deliveryFeeCents =
    readCents(payload.delivery_fee_cents) ?? (fulfillment === "pickup" ? 0 : null);
  const recordedDiscount = readCents(payload.discount_cents ?? payload.discounts_total_cents);
  const discountCents = recordedDiscount !== null && recordedDiscount > 0 ? recordedDiscount : null;
  const paymentMethod = order.payment_method ?? readText(payload.payment_method);
  const isCash = ["cash", "dinheiro"].includes(paymentMethod?.toLocaleLowerCase("pt-BR") ?? "");
  const cashChangeCents = isCash
    ? readCents(
        payload.cash_change_for_cents ?? payload.change_for_cents ?? payload.troco_para_cents,
      )
    : null;
  const cashChangeNeeded = isCash
    ? typeof payload.cash_change_needed === "boolean"
      ? payload.cash_change_needed
      : cashChangeCents !== null
        ? true
        : null
    : null;

  return {
    orderNumber: displayOrderNumber(order.external_id, order.id),
    fulfillment,
    addressLines: addressLines(payload, fulfillment),
    orderNotes: readStringList(payload.notes ?? payload.customer_notes),
    itemNotes,
    subtotalCents,
    deliveryFeeCents,
    discountCents,
    totalCents: order.total_cents,
    paymentMethodLabel: paymentMethodLabel(paymentMethod),
    paymentStatusLabel: paymentStatusLabel(payload),
    cashChangeCents,
    cashChangeNeeded,
    cashChangeNeedsClarification: isCash && cashChangeNeeded === null,
  };
}

export function elapsedSince(orderedAt: string, now: number): string {
  const received = Date.parse(orderedAt);
  if (!Number.isFinite(received)) return "Tempo não informado";
  const elapsedMinutes = Math.max(0, Math.floor((now - received) / 60_000));
  if (elapsedMinutes < 1) return "há menos de 1 min";
  if (elapsedMinutes < 60) return `há ${elapsedMinutes} min`;
  const hours = Math.floor(elapsedMinutes / 60);
  const minutes = elapsedMinutes % 60;
  return minutes > 0 ? `há ${hours}h ${minutes}min` : `há ${hours}h`;
}

export function modifierLabel(modifier: OrderModifier): string {
  const name = readText(modifier.name) ?? "Modificador";
  const value = modifier.price_delta_cents ?? modifier.priceDeltaCents;
  const cents = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(cents) || cents === 0) return name;

  const amount = new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(cents / 100);
  return `${name} (${cents > 0 ? "+" : "−"}${amount.replace(/^[+-]/, "")})`;
}

export function sortOrdersByAge<T extends { ordered_at: string }>(orders: ReadonlyArray<T>): T[] {
  return [...orders].sort((a, b) => {
    const dateA = Date.parse(a.ordered_at);
    const dateB = Date.parse(b.ordered_at);
    const safeA = Number.isFinite(dateA) ? dateA : Number.POSITIVE_INFINITY;
    const safeB = Number.isFinite(dateB) ? dateB : Number.POSITIVE_INFINITY;
    return safeA - safeB;
  });
}
