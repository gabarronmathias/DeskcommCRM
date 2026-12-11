import sharp from "sharp";

export type SarahOrderCardStage = "awaiting_confirmation" | "registered";

export interface SarahOrderCardItem {
  name: string;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
  modifiers: ReadonlyArray<{ name: string; priceDeltaCents: number }>;
  notes: ReadonlyArray<string>;
}

export interface SarahOrderCardData {
  stage: SarahOrderCardStage;
  establishment: string;
  items: ReadonlyArray<SarahOrderCardItem>;
  subtotalCents: number;
  deliveryFeeCents: number;
  discountCents: number;
  totalCents: number;
  fulfillment: "delivery" | "pickup";
  paymentMethod: string;
  orderStatus: string | null;
  paymentStatus: string | null;
}

const money = (cents: number): string =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Convert only the authoritative server snapshot returned by the foodservice tools. */
export function orderCardFromRuntimeData(
  value: Record<string, unknown>,
  stage: SarahOrderCardStage,
  establishment: string,
): SarahOrderCardData | null {
  if (stage === "awaiting_confirmation" && value.checkout_ready !== true) return null;
  if (stage === "registered" && value.order_created !== true) return null;

  const rawItems = value.cart_items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) return null;
  const items: SarahOrderCardItem[] = [];
  for (const candidate of rawItems) {
    const item = record(candidate);
    if (!item) return null;
    const name = typeof item.productName === "string" ? item.productName.trim() : "";
    const quantity = item.quantity;
    const unitPriceCents = item.unitPriceCents;
    if (!name || !Number.isSafeInteger(quantity) || (quantity as number) < 1 || !integer(unitPriceCents)) return null;

    const modifiers = Array.isArray(item.modifiers)
      ? item.modifiers.flatMap((candidateModifier) => {
          const modifier = record(candidateModifier);
          return modifier && typeof modifier.name === "string" && integer(modifier.priceDeltaCents)
            ? [{ name: modifier.name, priceDeltaCents: modifier.priceDeltaCents }]
            : [];
        })
      : [];
    const notes = Array.isArray(item.notes)
      ? item.notes.filter((note): note is string => typeof note === "string" && note.trim() !== "")
      : [];
    const unitWithModifiers = unitPriceCents + modifiers.reduce((sum, modifier) => sum + modifier.priceDeltaCents, 0);
    items.push({
      name,
      quantity: quantity as number,
      unitPriceCents: unitWithModifiers,
      lineTotalCents: unitWithModifiers * (quantity as number),
      modifiers,
      notes,
    });
  }

  const subtotalCents = value.subtotal_cents;
  const deliveryFeeCents = value.delivery_fee_cents;
  const discountCents = value.discount_cents ?? 0;
  if (!integer(subtotalCents) || !integer(deliveryFeeCents) || !integer(discountCents)) return null;
  if (value.fulfillment !== "delivery" && value.fulfillment !== "pickup") return null;
  if (typeof value.payment_method !== "string" || value.payment_method.trim() === "") return null;

  const orderStatus = stage === "registered" && typeof value.oms_status === "string" ? value.oms_status : null;
  const paymentStatus = stage === "registered" && typeof value.payment_status === "string" ? value.payment_status : null;
  if (stage === "registered" && (orderStatus === null || paymentStatus === null)) return null;

  return {
    stage,
    establishment: establishment.trim() || "Estabelecimento",
    items,
    subtotalCents,
    deliveryFeeCents,
    discountCents,
    totalCents: subtotalCents + deliveryFeeCents - discountCents,
    fulfillment: value.fulfillment,
    paymentMethod: value.payment_method,
    orderStatus,
    paymentStatus,
  };
}

/** Select a visual summary only from a successful, authoritative cart/OMS tool result. */
export function orderCardFromFoodserviceActionResult(
  action: string,
  result: { ok: boolean; data?: Record<string, unknown> },
  establishment: string,
): SarahOrderCardData | null {
  if (!result.ok || !result.data) return null;

  if (action === "confirm_order") {
    return orderCardFromRuntimeData(result.data, "registered", establishment);
  }

  if (["get_cart", "add_item", "remove_item", "set_quantity", "set_checkout"].includes(action)) {
    return orderCardFromRuntimeData(result.data, "awaiting_confirmation", establishment);
  }

  return null;
}

function methodLabel(method: string): string {
  const labels: Record<string, string> = {
    pix: "Pix",
    cash: "Dinheiro",
    credit_card: "Crédito",
    debit_card: "Débito",
  };
  return labels[method] ?? method;
}

function orderStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    pending: "Aguardando confirmação da equipe",
    confirmed: "Confirmado",
    preparing: "Em preparo",
    ready: "Pronto",
    out_for_delivery: "Saiu para entrega",
    completed: "Concluído",
    cancelled: "Cancelado",
  };
  return labels[status] ?? status;
}

function paymentStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    not_collected: "Não coletado",
    pending: "Aguardando pagamento",
    paid: "Pago",
    failed: "Não confirmado",
    refunded: "Estornado",
  };
  return labels[status] ?? status;
}

export function orderCardTextFallback(data: SarahOrderCardData): string {
  const lines = [data.stage === "registered" ? "Pedido registrado" : "Resumo do pedido", ""];
  for (const item of data.items) {
    lines.push(`• ${item.name} — ${item.quantity} × ${money(item.unitPriceCents)} = ${money(item.lineTotalCents)}`);
    for (const modifier of item.modifiers) {
      lines.push(`  ${modifier.name}${modifier.priceDeltaCents ? ` (${money(modifier.priceDeltaCents)})` : ""}`);
    }
    for (const note of item.notes) lines.push(`  Observação: ${note}`);
  }
  lines.push("", `Subtotal: ${money(data.subtotalCents)}`);
  if (data.fulfillment === "delivery") lines.push(`Taxa de entrega: ${money(data.deliveryFeeCents)}`);
  if (data.discountCents > 0) lines.push(`Desconto: −${money(data.discountCents)}`);
  lines.push(`Total: ${money(data.totalCents)}`, "", data.fulfillment === "pickup" ? "Retirada" : "Entrega", `Pagamento: ${methodLabel(data.paymentMethod)}`);
  if (data.stage === "registered") {
    lines.push(`Status do pedido: ${orderStatusLabel(data.orderStatus!)}`, `Status do pagamento: ${paymentStatusLabel(data.paymentStatus!)}`);
  } else {
    lines.push("Aguardando sua confirmação. Responda “Confirmo” para registrar ou diga o que deseja alterar.");
  }
  return lines.join("\n");
}

export function orderCardCaption(data: SarahOrderCardData): string {
  return data.stage === "registered"
    ? `Pedido registrado. Status: ${orderStatusLabel(data.orderStatus!)}. Pagamento: ${paymentStatusLabel(data.paymentStatus!)}.`
    : "Confira o resumo visual. Responda “Confirmo” para registrar ou diga o que deseja alterar.";
}

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function wrap(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length <= maxChars || line === "") line = next;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

function text(x: number, y: number, value: string, size: number, fill: string, weight = 400, anchor = "start"): string {
  return `<text x="${x}" y="${y}" fill="${fill}" font-family="DejaVu Sans, sans-serif" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${escapeXml(value)}</text>`;
}

export function renderSarahOrderCardSvg(data: SarahOrderCardData): string {
  const lines: string[] = [];
  let y: number;
  const rows: Array<{ item: SarahOrderCardItem; names: string[]; extras: string[]; height: number }> = data.items.map((item) => {
    const names = wrap(item.name, 34);
    const extras = [
      ...item.modifiers.map((m) => `＋ ${m.name}${m.priceDeltaCents ? ` · ${money(m.priceDeltaCents)}` : ""}`),
      ...item.notes.map((note) => `Obs.: ${note}`),
    ].flatMap((extra) => wrap(extra, 64));
    return { item, names, extras, height: Math.max(124, names.length * 39 + 60 + extras.length * 30) };
  });
  const itemsHeight = rows.reduce((sum, row) => sum + row.height, 0);
  const registered = data.stage === "registered";
  const panelBottom = 360 + itemsHeight;
  let summaryY = panelBottom + 36;
  const summaryRowCount = 1 + (data.fulfillment === "delivery" ? 1 : 0) + (data.discountCents > 0 ? 1 : 0);
  const totalY = summaryY + summaryRowCount * 46 + 24;
  const checkoutY = totalY + 106;
  const statusY = checkoutY + 86;
  const height = Math.max(820, checkoutY + 164);

  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="${height}" viewBox="0 0 1080 ${height}">`);
  lines.push(`<rect width="1080" height="${height}" fill="#111719"/>`);
  lines.push(`<rect x="0" y="0" width="1080" height="12" fill="#e8b248"/>`);
  lines.push(text(64, 76, data.establishment.toLocaleUpperCase("pt-BR"), 27, "#e8b248", 700));
  lines.push(text(64, 110, "ATENDIMENTO SARAH", 18, "#abb8b3", 600));
  lines.push(`<rect x="842" y="48" width="174" height="52" rx="26" fill="#182224" stroke="#e8b248" stroke-width="2"/>`);
  lines.push(text(929, 82, data.fulfillment === "pickup" ? "RETIRADA" : "ENTREGA", 20, "#f5c968", 700, "middle"));
  lines.push(`<line x1="64" y1="134" x2="1016" y2="134" stroke="#303b3d" stroke-width="2"/>`);
  lines.push(text(64, 194, registered ? "Pedido registrado" : "Confira seu pedido", 47, "#f8f4e9", 700));
  lines.push(text(64, 231, registered ? "Resumo confirmado no atendimento" : "Confira os itens e valores antes de confirmar", 23, "#b9c4bd"));

  lines.push(`<rect x="64" y="260" width="952" height="${itemsHeight + 100}" rx="20" fill="#192224" stroke="#344143" stroke-width="2"/>`);
  lines.push(text(94, 306, "PRODUTO", 20, "#aeb9b4", 700));
  lines.push(text(986, 306, "VALOR", 20, "#aeb9b4", 700, "end"));
  y = 338;
  for (const { item, names, extras, height: rowHeight } of rows) {
    lines.push(`<line x1="92" y1="${y}" x2="988" y2="${y}" stroke="#303b3d" stroke-width="1.5"/>`);
    let nameY = y + 44;
    for (const name of names) {
      lines.push(text(94, nameY, name, 34, "#f7f3e9", 700));
      nameY += 39;
    }
    const quantityY = nameY + 5;
    lines.push(text(94, quantityY, `${item.quantity} × ${money(item.unitPriceCents)}`, 24, "#b9c4bd"));
    lines.push(text(986, y + 51, money(item.lineTotalCents), 34, "#f7f3e9", 700, "end"));
    let extraY = quantityY + 31;
    for (const extra of extras) {
      lines.push(text(106, extraY, extra, 20, extra.startsWith("Obs.") ? "#e8b248" : "#b9c4bd"));
      extraY += 30;
    }
    y += rowHeight;
  }

  const summaryRow = (label: string, value: string, color = "#c3cdc7") => {
    lines.push(text(80, summaryY, label, 24, color));
    lines.push(text(1000, summaryY, value, 24, color, 500, "end"));
    summaryY += 46;
  };
  summaryRow("Subtotal", money(data.subtotalCents));
  if (data.fulfillment === "delivery") summaryRow("Taxa de entrega", money(data.deliveryFeeCents));
  if (data.discountCents > 0) summaryRow("Desconto", `−${money(data.discountCents)}`, "#7ed6a2");
  lines.push(`<rect x="64" y="${totalY - 40}" width="952" height="92" rx="18" fill="#e8b248"/>`);
  lines.push(text(94, totalY + 20, "TOTAL", 28, "#111719", 700));
  lines.push(text(986, totalY + 33, money(data.totalCents), 50, "#111719", 800, "end"));
  lines.push(text(80, checkoutY, data.fulfillment === "pickup" ? "Retirada" : "Entrega", 26, "#f7f3e9", 600));
  lines.push(text(1000, checkoutY, `Pagamento: ${methodLabel(data.paymentMethod)}`, 26, "#f7f3e9", 600, "end"));
  lines.push(`<line x1="64" y1="${statusY - 34}" x2="1016" y2="${statusY - 34}" stroke="#344143" stroke-width="1.5"/>`);
  if (registered) {
    lines.push(`<g role="img" aria-label="Status do pedido registrado com confirmação verde"><circle cx="80" cy="${statusY - 8}" r="18" fill="#276b3d"/><path d="M71 ${statusY - 8} l6 6 l12 -14" fill="none" stroke="#f2fff4" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></g>`);
  }
  lines.push(text(registered ? 112 : 64, statusY, registered ? orderStatusLabel(data.orderStatus!) : "Aguardando sua confirmação", 24, registered ? "#8fe0aa" : "#f5c968", 700));
  if (registered) lines.push(text(112, statusY + 36, `Pagamento: ${paymentStatusLabel(data.paymentStatus!)}`, 22, "#b9c4bd"));
  else lines.push(text(64, statusY + 36, "Responda “Confirmo” para registrar ou diga o que deseja alterar.", 20, "#b9c4bd"));
  lines.push("</svg>");
  return lines.join("");
}

export async function renderSarahOrderCardPng(data: SarahOrderCardData): Promise<Buffer> {
  return sharp(Buffer.from(renderSarahOrderCardSvg(data))).png({ compressionLevel: 9 }).toBuffer();
}

