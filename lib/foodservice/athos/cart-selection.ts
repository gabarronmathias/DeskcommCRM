/**
 * Detector de selecao de itens para o cart Athos (briefing recovery
 * Athos x Sarah E2E 2026-09-13).
 *
 * Reconhece padroes como:
 *   "quero 2 bolo de chocolate"
 *   "2 bolos de chocolate"
 *   "1 torta de morango e 1 bolo"
 *
 * Resolve cada item contra o catalogo CRM do bridge (athos-catalog.ts) e retorna
 * a lista de AthosCartItem. Itens nao encontrados sao IGNORADOS com aviso -
 * NAO inventamos preco (regra do briefing: preco sempre do catalogo, nunca
 * do LLM).
 */

import type {
  AthosCatalog,
  AthosCatalogProduct,
} from './athos-catalog';
import { resolveAthosCatalogProductByName } from './athos-catalog';
import type { AthosCartItem } from './order-state';

const CART_SELECTION_RE =
  /\b(?:(?:quero|qero|preciso|seria|seriam)\s+)?(\d{1,3})\s+(?:de\s+|x\s+)?([\p{L}\p{N}\s\-']{3,80}?)(?=\s*(?:,|\.|;|e\s+\d|por\s+favor|$|pra\s+\d|brigad|$))(?=\s*(?:,|\.|;|e\s+|$|por favor|$|brigad|$))/giu;

const SINGLE_CART_SELECTION_RE =
  /\b(?:quero|qero|preciso|gostaria\s+de|vou\s+querer|me\s+ve)\s+(?:(?:um|uma)\s+)?(.+?)(?=\s+(?:para|pra)\s+(?:entrega|retirada|retirar)|[.!?;]|$)/iu;

export interface CartSelectionResult {
  matched: boolean;
  items: ReadonlyArray<AthosCartItem>;
  unresolvedNames: ReadonlyArray<string>;
  ambiguousNames: ReadonlyArray<string>;
}

export function detectAndResolveCartSelection(
  text: string,
  catalog: AthosCatalog,
): CartSelectionResult {
  const items: AthosCartItem[] = [];
  const unresolved: string[] = [];
  const ambiguous: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(CART_SELECTION_RE)) {
    const quantityRaw = match[1] ?? '';
    const nameRaw = match[2] ?? '';
    const quantity = Number.parseInt(quantityRaw, 10);
    const name = normalizeRequestedProduct(nameRaw);
    const notes = requestedItemNotes(nameRaw);
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > 99) continue;
    if (name.length < 3) continue;
    if (seen.has(name.toLocaleLowerCase('pt-BR'))) continue;
    seen.add(name.toLocaleLowerCase('pt-BR'));
    const resolution = resolveRequestedProduct(catalog, name);
    const product = resolution.product;
    if (resolution.ambiguous) ambiguous.push(name);
    if (product === null) {
      if (!resolution.ambiguous) unresolved.push(name);
      continue;
    }
    items.push(toCartItem(product, quantity, notes));
  }
  if (items.length === 0 && unresolved.length === 0) {
    const singleMatch = SINGLE_CART_SELECTION_RE.exec(text.trim());
    const rawName = singleMatch?.[1]?.trim().replace(/[.!?;]+$/, '').trim();
    const name = rawName ? normalizeRequestedProduct(rawName) : undefined;
    if (name && name.length >= 3) {
      const resolution = resolveRequestedProduct(catalog, name);
      const product = resolution.product;
      if (resolution.ambiguous) ambiguous.push(name);
      if (product === null) {
        if (!resolution.ambiguous) unresolved.push(name);
      } else {
        items.push(toCartItem(product, 1, requestedItemNotes(rawName ?? '')));
      }
    }
  }
  return {
    matched: items.length > 0,
    items,
    unresolvedNames: unresolved,
    ambiguousNames: ambiguous,
  };
}

function toCartItem(
  product: AthosCatalogProduct,
  quantity: number,
  notes: ReadonlyArray<string> = [],
): AthosCartItem {
  return {
    externalProductId: product.id,
    productName: product.name,
    quantity,
    unitPriceCents: product.priceCents,
    modifiers: [],
    ...(notes.length > 0 ? { notes } : {}),
  };
}

function normalizeRequestedProduct(value: string): string {
  return value
    .replace(/\bsem\s+cebolas?\b/giu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function requestedItemNotes(value: string): ReadonlyArray<string> {
  return /\bsem\s+cebolas?\b/iu.test(value) ? ['Sem cebola'] : [];
}

function resolveRequestedProduct(
  catalog: AthosCatalog,
  name: string,
): { product: AthosCatalogProduct | null; ambiguous: boolean } {
  const normalized = normalizeProductQuery(name);
  const queryTokens = normalized.split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3 && !['pizza', 'grande', 'individual', 'media', 'pequena'].includes(token));
  const asksPizza = /\bpizzas?\b/iu.test(name);
  const requestedSize = /\bgrande\b/iu.test(name) ? 'grande'
    : /\bindividual\b/iu.test(name) ? 'individual' : null;
  if (queryTokens.length === 0) return { product: null, ambiguous: false };

  const candidates = catalog.products.filter((candidate) => {
    const productName = normalizeProductQuery(candidate.name);
    const productTokens = new Set(productName.split(/[^\p{L}\p{N}]+/u));
    if (asksPizza && !productTokens.has('pizza')) return false;
    if (requestedSize !== null && !productTokens.has(requestedSize)) return false;
    return queryTokens.every((token) => productTokens.has(token));
  });
  if (candidates.length === 1) return { product: candidates[0]!, ambiguous: false };
  if (candidates.length > 1) return { product: null, ambiguous: true };

  // Produtos não-pizza mantêm a resolução histórica por nome, sem permitir que
  // uma palavra genérica de tamanho escolha um sabor diferente por acidente.
  if (!asksPizza && queryTokens.length > 0) {
    const fallback = resolveAthosCatalogProductByName(catalog, name);
    if (fallback && queryTokens.some((token) => normalizeProductQuery(fallback.name).split(/[^\p{L}\p{N}]+/u).includes(token))) {
      return { product: fallback, ambiguous: false };
    }
  }
  return { product: null, ambiguous: false };
}

function normalizeProductQuery(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR');
}

/** Checks product identity, not conversational intent. The LLM interprets whether
 * the customer selected the item; this guard only prevents a tool argument from
 * mutating the cart with a product the latest customer message does not identify. */
export function customerMessageIdentifiesProduct(text: string, productName: string): boolean {
  const generic = new Set([
    'pizza', 'pizzas', 'grande', 'medio', 'media', 'individual', 'pequena', 'pequeno',
    'familia', 'familiares', 'combo', 'combos', 'porcao', 'porcoes', 'lanche', 'lanches',
    'bebida', 'bebidas', 'entrega', 'retirada', 'retirar', 'delivery', 'unidade', 'unidades',
  ]);
  const identityTokens = normalizeProductQuery(productName)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3 && !generic.has(token));
  if (identityTokens.length === 0) return false;
  const messageTokens = new Set(normalizeProductQuery(text).split(/[^\p{L}\p{N}]+/u));
  return identityTokens.some((token) => messageTokens.has(token));
}

/**
 * Confirma uma oferta concreta do turno imediatamente anterior. A intenção
 * positiva precisa ser explícita, e a mensagem anterior precisa mencionar o
 * mesmo item e propor sua inclusão. Uma recusa ou preferência por alternativa
 * nunca autoriza a mutação do carrinho.
 */
export function customerAcceptsOfferedProduct(
  currentMessage: string,
  previousAssistantMessage: string,
  productName: string,
): boolean {
  const productIdentity = offeredProductIdentityTokens(productName);
  const offeredIdentity = new Set(offeredProductIdentityTokens(previousAssistantMessage));
  if (productIdentity.length === 0 || !productIdentity.every((token) => offeredIdentity.has(token))) return false;

  const current = normalizeProductQuery(currentMessage).trim();
  if (/^(?:nao|prefiro|melhor|deixa|troca|em vez|nao quero)\b/u.test(current)) return false;
  const explicitAcceptance = /^(?:sim|isso|claro|pode(?: ser)?|perfeito|ok(?:ay)?|confirmo|confirmar|quero(?: sim)?|fechado|manda ver|inclui|inclua|adiciona|coloca)(?:\b|$)/u;
  if (!explicitAcceptance.test(current)) return false;

  const previous = normalizeProductQuery(previousAssistantMessage);
  return /\bquer(?: que eu)? (?:inclua|adicione|coloque|acrescente|incluir|adicionar|colocar)\b/u.test(previous)
    || /\bposso (?:incluir|adicionar|colocar|acrescentar|tentar)\b/u.test(previous)
    || /\b(?:inclua|adicione|coloque|acrescente) (?:no pedido|no carrinho|junto)\b/u.test(previous)
    || /\b(?:confirma|confirmo|confirmar)\b.{0,100}\b(?:quer|deseja|posso|incluir|adicionar|colocar|tentar)\b/u.test(previous)
    || /\bquer (?:incluir|adicionar|colocar|acrescentar)\b/u.test(previous);
}

const OFFER_IDENTITY_FILLER_WORDS = new Set([
  'a', 'as', 'o', 'os', 'um', 'uma', 'uns', 'umas', 'de', 'do', 'da', 'dos', 'das',
  'em', 'no', 'na', 'nos', 'nas', 'por', 'para', 'pra', 'com', 'sem', 'e', 'ou',
  'pizza', 'pizzas', 'bebida', 'bebidas', 'refrigerante', 'refrigerantes', 'refri', 'refris',
  'suco', 'sucos', 'agua', 'aguas', 'produto', 'produtos', 'item', 'itens', 'combo', 'combos',
  'porcao', 'porcoes',
]);

function offeredProductIdentityTokens(value: string): string[] {
  return normalizeProductQuery(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .flatMap((token) => {
      const compactVolume = /^(\d+(?:[.,]\d+)?)(ml|l)$/u.exec(token);
      if (compactVolume) return [compactVolume[1]!.replace(',', '.'), compactVolume[2] === 'l' ? 'litro' : 'ml'];
      if (/^\d+(?:[.,]\d+)?$/u.test(token)) return [token.replace(',', '.')];
      if (token === 'l') return ['litro'];
      return [token.length > 4 && token.endsWith('s') ? token.slice(0, -1) : token];
    })
    .filter((token) => !OFFER_IDENTITY_FILLER_WORDS.has(token));
}
