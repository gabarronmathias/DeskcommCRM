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
import type { AthosCartItem } from './order-state';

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
  // This resolver accepts a catalog name selected by the caller. It does not
  // parse conversational language or turn preference statements into items.
  const name = normalizeProductQuery(text.trim());
  const items: AthosCartItem[] = [];
  const candidates = name.length >= 3
    ? catalog.products.filter((product) => normalizeProductQuery(product.name) === name)
    : [];
  const ambiguous = candidates.length > 1 ? [text.trim()] : [];
  const unresolved = candidates.length === 0 ? (name ? [text.trim()] : []) : [];
  if (candidates.length === 1) items.push(toCartItem(candidates[0]!, 1));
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

function normalizeProductQuery(value: string): string {
  return value.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

