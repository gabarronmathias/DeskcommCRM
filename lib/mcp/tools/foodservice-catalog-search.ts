export interface SearchableFoodProduct {
  id: string;
  category_id: string | null;
  name: string;
  description: string | null;
  price_cents: number;
  is_available: boolean;
  sort_order?: number;
}

export interface SearchableFoodCategory {
  id: string;
  name: string;
  description?: string | null;
}

export interface RankedFoodProduct {
  product: SearchableFoodProduct;
  score: number;
}

/** Busca sem limite de corpus; a paginação é aplicada somente depois da busca. */
export function searchFoodCatalogProducts(args: {
  products: ReadonlyArray<SearchableFoodProduct>;
  categories: ReadonlyArray<SearchableFoodCategory>;
  term: string;
  availableOnly: boolean;
}): RankedFoodProduct[] {
  const term = normalizeCatalogSearch(args.term);
  const queryTokens = canonicalTokens(term);
  if (queryTokens.length === 0) return [];

  const matchingCategories = new Set(args.categories
    .filter((category) => textMatches(args.term, `${category.name} ${category.description ?? ''}`))
    .map((category) => category.id));

  return args.products
    .filter((product) => !args.availableOnly || product.is_available)
    .map((product) => {
      const name = normalizeCatalogSearch(product.name);
      const description = normalizeCatalogSearch(product.description ?? '');
      const exactName = name === term;
      const nameContains = name.includes(term);
      const tokensInName = tokensMatch(queryTokens, canonicalTokens(name));
      const descriptionMatch = textMatches(args.term, description);
      const categoryMatch = product.category_id !== null && matchingCategories.has(product.category_id);
      const score = exactName ? 1000
        : nameContains ? 800
          : tokensInName ? 600
            : descriptionMatch ? 400
              : categoryMatch ? 300
                : 0;
      return { product, score };
    })
    .filter((result) => result.score > 0)
    .sort((a, b) => b.score - a.score
      || (a.product.sort_order ?? 0) - (b.product.sort_order ?? 0)
      || a.product.name.localeCompare(b.product.name, 'pt-BR')
      || a.product.id.localeCompare(b.product.id));
}

export function normalizeCatalogSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/\b(?:mucarela|mussarela|muzzarela|muzarela|mozzarella)\b/gu, 'mussarela')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function textMatches(query: string, text: string): boolean {
  const normalizedQuery = normalizeCatalogSearch(query);
  const normalizedText = normalizeCatalogSearch(text);
  if (!normalizedQuery || !normalizedText) return false;
  if (normalizedText.includes(normalizedQuery)) return true;
  return tokensMatch(canonicalTokens(normalizedQuery), canonicalTokens(normalizedText));
}

function tokensMatch(queryTokens: ReadonlyArray<string>, targetTokens: ReadonlyArray<string>): boolean {
  return queryTokens.length > 0 && queryTokens.every((queryToken) =>
    targetTokens.some((targetToken) => targetToken === queryToken
      || targetToken.startsWith(queryToken)
      || (queryToken.length >= 4 && targetToken.includes(queryToken))),
  );
}

function canonicalTokens(value: string): string[] {
  return value.split(/\s+/u).filter(Boolean).map((token) =>
    token.length > 4 && token.endsWith('s') ? token.slice(0, -1) : token,
  );
}
