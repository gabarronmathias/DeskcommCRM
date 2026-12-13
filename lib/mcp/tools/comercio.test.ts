import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

import { crmSearchFoodProducts, crmSearchProducts } from "./comercio";
import { searchFoodCatalogProducts } from "./foodservice-catalog-search";
import type { McpContext } from "../types";

function makeContext(result: { data: unknown[]; error: null }) {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    ilike: vi.fn(),
    limit: vi.fn(),
    then: (resolve: (value: typeof result) => unknown) =>
      Promise.resolve(result).then(resolve),
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.ilike.mockReturnValue(query);
  query.limit.mockReturnValue(query);

  const from = vi.fn(() => query);
  const context = {
    organizationId: "d31a7319-c347-40f6-96f1-640353a97ae0",
    supabase: { from },
  } as unknown as McpContext;

  return { context, from, query };
}

describe("crm_search_products — catálogo foodservice", () => {
  it("busca no food_products, limita à organização e filtra disponibilidade", async () => {
    const product = {
      id: "product-1",
      name: "Torta de Morango",
      description: "Torta artesanal de morango.",
      price_cents: 1500,
      is_available: true,
      image_url: null,
      sku: "TORTA-MORANGO",
      category_id: "category-1",
    };
    const { context, from, query } = makeContext({ data: [product], error: null });

    const result = await crmSearchProducts.handler(
      { termo: "Morango", limite: 10, somente_disponiveis: true },
      context,
    );

    expect(from).toHaveBeenCalledExactlyOnceWith("food_products");
    expect(query.eq).toHaveBeenCalledWith(
      "organization_id",
      "d31a7319-c347-40f6-96f1-640353a97ae0",
    );
    expect(query.eq).toHaveBeenCalledWith("is_available", true);
    expect(query.ilike).toHaveBeenCalledWith("name", "%Morango%");
    expect(result).toEqual({ produtos: [product] });
  });

  it("não filtra disponibilidade quando solicitada a busca de todos os itens", async () => {
    const { context, from, query } = makeContext({ data: [], error: null });

    await crmSearchProducts.handler(
      { termo: "Morango", limite: 10, somente_disponiveis: false },
      context,
    );

    expect(from).toHaveBeenCalledExactlyOnceWith("food_products");
    expect(query.eq).not.toHaveBeenCalledWith("is_available", true);
    expect(query.ilike).toHaveBeenCalledWith("name", "%Morango%");
  });
});

describe("cobertura exaustiva do catálogo ativo Foodservice", () => {
  const organizationId = "tenant-chopperia";
  const products = createActiveProducts(192, organizationId);
  const ids = {
    portuguesa: "zz-product-portuguesa-grande",
    calabresa: "zz-product-calabresa-grande",
    tropical: "zz-product-tropical-grande",
    mussarela: "zz-product-mussarela-grande",
  };
  const categories = [{ id: "pizzas", name: "Pizzas", description: "Sabores e tamanhos" }];

  it("encontra cada produto ativo pelo nome, sem divergência de preço, tenant ou variante", () => {
    const matched = products.flatMap((product) => searchFoodCatalogProducts({
      products,
      categories,
      term: product.name,
      availableOnly: true,
    }).map((result) => result.product));
    const byId = new Map(matched.map((product) => [product.id, product]));
    const searchable = products.filter((product) => byId.has(product.id));
    const missing = products.filter((product) => !byId.has(product.id));
    const priceMismatches = products.filter((product) => byId.get(product.id)?.price_cents !== product.price_cents);
    const wrongTenant = products.filter((product) => byId.has(product.id) && product.organization_id !== organizationId);

    expect({
      ACTIVE_PRODUCTS_TOTAL: products.length,
      SEARCHABLE_PRODUCTS_TOTAL: searchable.length,
      MISSING_PRODUCTS: missing.map((product) => product.name),
      PRICE_MISMATCHES: priceMismatches.map((product) => product.name),
      WRONG_TENANT: wrongTenant.map((product) => product.id),
    }).toEqual({
      ACTIVE_PRODUCTS_TOTAL: 192,
      SEARCHABLE_PRODUCTS_TOTAL: 192,
      MISSING_PRODUCTS: [],
      PRICE_MISMATCHES: [],
      WRONG_TENANT: [],
    });
  });

  it.skipIf(!process.env.SARAH_CHOPPERIA_CATALOG_SNAPSHOT)(
    "audita todos os produtos ativos da Chopperia exportados da fonte de produção",
    () => {
      const snapshotPath = process.env.SARAH_CHOPPERIA_CATALOG_SNAPSHOT;
      if (!snapshotPath) throw new Error("SARAH_CHOPPERIA_CATALOG_SNAPSHOT ausente");
      const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
        organization_id: string;
        categories: Array<{ id: string; name: string; description: string | null }>;
        products: Array<{
          id: string;
          organization_id: string;
          category_id: string | null;
          name: string;
          description: string | null;
          price_cents: number;
          is_available: boolean;
          sort_order: number;
        }>;
      };
      const active = snapshot.products.filter((product) => product.is_available);
      const matchedPrices = new Map<string, number>();
      for (const product of active) {
        const match = searchFoodCatalogProducts({
        products: active,
        categories: snapshot.categories,
        term: product.name,
        availableOnly: true,
        }).find((candidate) => candidate.product.id === product.id);
        if (match !== undefined) matchedPrices.set(match.product.id, match.product.price_cents);
      }
      const missing = active.filter((product) => !matchedPrices.has(product.id));
      const priceMismatches = active.filter((product) => matchedPrices.get(product.id) !== product.price_cents);
      const wrongTenant = active.filter((product) => product.organization_id !== snapshot.organization_id);

      expect(snapshot.organization_id).toBe("20e9decd-4c08-4363-a080-e088e1357ffd");
      expect({ active: active.length, searchable: matchedPrices.size, missing, priceMismatches, wrongTenant })
        .toEqual({ active: active.length, searchable: active.length, missing: [], priceMismatches: [], wrongTenant: [] });
    },
  );

  it.each([
    ["Portuguesa", "zz-product-portuguesa-grande"],
    ["CALABRESA", "zz-product-calabresa-grande"],
    ["tropical", "zz-product-tropical-grande"],
    ["MUSSARELA", "zz-product-mussarela-grande"],
    ["muçarela", "zz-product-mussarela-grande"],
  ])("localiza o sabor %s mesmo fora dos primeiros resultados gerais", (term, expectedId) => {
    const match = searchFoodCatalogProducts({ products, categories, term, availableOnly: true });
    expect(match.map((result) => result.product.id)).toContain(expectedId);
  });

  it("procura categoria, parte de nome e característica de descrição", () => {
    expect(searchFoodCatalogProducts({ products, categories, term: "pizzas", availableOnly: true })).toHaveLength(192);
    expect(searchFoodCatalogProducts({ products, categories, term: "portug", availableOnly: true }).map((row) => row.product.id))
      .toContain(ids.portuguesa);
    expect(searchFoodCatalogProducts({ products, categories, term: "borda recheada", availableOnly: true }).map((row) => row.product.id))
      .toContain(ids.portuguesa);
  });

  it("recupera produto em pergunta natural com palavras extras e formas sem acento", () => {
    const question = "Boa noite, somos duas pessoas, vocês têm pizza portuguesa?";
    const match = searchFoodCatalogProducts({ products, categories, term: question, availableOnly: true });
    expect(match.map((row) => row.product.id)).toContain(ids.portuguesa);

    const explicitSize = searchFoodCatalogProducts({
      products,
      categories,
      term: "Quero uma Pizza Portuguesa Grande.",
      availableOnly: true,
    });
    expect(explicitSize.filter((row) => row.score === explicitSize[0]?.score).map((row) => row.product.id))
      .toEqual([ids.portuguesa]);

    const deliveryIntent = searchFoodCatalogProducts({
      products,
      categories,
      term: "Quero uma Pizza Calabresa Grande para entrega.",
      availableOnly: true,
    });
    expect(deliveryIntent.filter((row) => row.score === deliveryIntent[0]?.score).map((row) => row.product.id))
      .toEqual([ids.calabresa]);
  });

  it("resolve refrigerante como categoria de bebidas e preserva o filtro de volume", () => {
    const beverageProducts = [
      { ...products[0]!, id: "coca-2l", category_id: "beverages", name: "COCA 2 LITROS", price_cents: 1800 },
      { ...products[0]!, id: "guarana-2l", category_id: "beverages", name: "GUARANA 2 LITROS", price_cents: 1800 },
      { ...products[0]!, id: "coca-600ml", category_id: "beverages", name: "COCA 600 ML", price_cents: 800 },
      { ...products[0]!, id: "growler-1l", category_id: "beverages", name: "GROWLER DE CHOPP 1 LITRO", price_cents: 5190 },
    ];
    const beverageCategories = [{ id: "beverages", name: "Bebidas", description: null }];

    for (const term of ["refrigerante de 2L", "refri 2 litros", "REFRIGERANTES 2 L", "Quero refrigerante de 2L. Quais opções vocês têm?"]) {
      expect(searchFoodCatalogProducts({
        products: beverageProducts,
        categories: beverageCategories,
        term,
        availableOnly: true,
      }).map(({ product }) => product.id)).toEqual(["coca-2l", "guarana-2l"]);
    }

    expect(searchFoodCatalogProducts({
      products: beverageProducts,
      categories: beverageCategories,
      term: "Adicione um Guaraná 2L.",
      availableOnly: true,
    }).map(({ product }) => product.id)).toEqual(["guarana-2l"]);
  });

  it("a ferramenta pagina os matches completos e consulta modificadores do produto retornado", async () => {
    const toolProducts = createActiveProducts(1203, organizationId);
    const calls: Array<{ table: string; range?: [number, number]; eq: Array<[string, unknown]> }> = [];
    const groups = [{ id: "group-1", product_id: ids.portuguesa, name: "Borda", min_select: 0, max_select: 1, is_required: false }];
    const modifiers = [{ group_id: "group-1", name: "Catupiry", price_delta_cents: 1000, is_available: true }];
    const supabase = {
      from: (table: string) => {
        const call = { table, range: undefined as [number, number] | undefined, eq: [] as Array<[string, unknown]>, in: [] as Array<[string, readonly unknown[]]> };
        calls.push(call);
        const query = {
          select: () => query,
          eq: (column: string, value: unknown) => { call.eq.push([column, value]); return query; },
          in: (column: string, values: readonly unknown[]) => { call.in.push([column, values]); return query; },
          order: () => query,
          range: (start: number, end: number) => { call.range = [start, end]; return query; },
          then: (resolve: (value: { data: unknown[]; error: null }) => unknown) => {
            const eq = Object.fromEntries(call.eq);
            const inFilter = call.in.at(-1);
            const rows = table === "food_products" ? toolProducts.filter((product) => {
              if (eq.organization_id !== organizationId) return false;
              if (eq.is_available === true && !product.is_available) return false;
              return true;
            }).slice(call.range?.[0] ?? 0, (call.range?.[1] ?? toolProducts.length - 1) + 1)
              : table === "food_categories" ? [{ id: "pizzas", name: "Pizzas", description: "Sabores e tamanhos" }]
                : table === "food_modifier_groups" ? groups.filter((row) => inFilter?.[1].includes(row.product_id))
                  : table === "food_modifiers" ? modifiers.filter((row) => inFilter?.[1].includes(row.group_id))
                    : [];
            return Promise.resolve({ data: rows, error: null as null }).then(resolve);
          },
        };
        return query;
      },
    };
    const context = { organizationId, supabase } as unknown as McpContext;

    const firstPage = await crmSearchFoodProducts.handler(
      { termo: "pizzas", limite: 20, offset: 0, somente_disponiveis: true },
      context,
    ) as { total_encontrado: number; produtos: unknown[]; tem_mais: boolean; proxima_pagina?: number };
    expect(firstPage.total_encontrado).toBe(1203);
    expect(firstPage.produtos).toHaveLength(20);
    expect(firstPage.tem_mais).toBe(true);
    expect(firstPage.proxima_pagina).toBe(20);
    expect(calls.filter((call) => call.table === "food_products").map((call) => call.range)).toEqual([
      [0, 499], [500, 999], [1000, 1499],
    ]);
    expect(calls.filter((call) => call.table === "food_products").some((call) =>
      call.eq.some(([column, value]) => column === "organization_id" && value === organizationId),
    )).toBe(true);

    const portuguesa = await crmSearchFoodProducts.handler(
      { termo: "Portuguesa", limite: 20, offset: 0, somente_disponiveis: true },
      context,
    ) as { produtos: unknown[] };
    expect(portuguesa.produtos).toContainEqual(expect.objectContaining({
      nome: "Pizza Portuguesa (Grande)",
      preco_centavos: 11490,
      adicionais: [expect.objectContaining({ opcoes: [expect.objectContaining({ nome: "Catupiry", acrescimo_centavos: 1000 })] })],
    }));
  });
});

function createActiveProducts(total: number, organizationId: string) {
  const rows = Array.from({ length: total - 4 }, (_, index) => ({
    id: `product-${String(index).padStart(4, "0")}`,
    organization_id: organizationId,
    category_id: "pizzas",
    name: `Pizza Sabor ${index}`,
    description: "Massa fina com borda recheada disponível.",
    price_cents: 10000 + index,
    is_available: true,
    sort_order: index,
  }));
  rows.push(
    { id: "zz-product-portuguesa-grande", organization_id: organizationId, category_id: "pizzas", name: "Pizza Portuguesa (Grande)", description: "Massa fina com borda recheada.", price_cents: 11490, is_available: true, sort_order: 3000 },
    { id: "zz-product-calabresa-grande", organization_id: organizationId, category_id: "pizzas", name: "Pizza Calabresa (Grande)", description: "Calabresa com cebola.", price_cents: 11490, is_available: true, sort_order: 3001 },
    { id: "zz-product-tropical-grande", organization_id: organizationId, category_id: "pizzas", name: "Pizza Tropical (Grande)", description: "Abacaxi e presunto.", price_cents: 11490, is_available: true, sort_order: 3002 },
    { id: "zz-product-mussarela-grande", organization_id: organizationId, category_id: "pizzas", name: "Pizza Mussarela (Grande)", description: "Mussarela e molho.", price_cents: 11490, is_available: true, sort_order: 3003 },
  );
  return rows;
}
