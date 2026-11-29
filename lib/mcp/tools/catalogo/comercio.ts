/**
 * Capacidades de COMÉRCIO e PRIVACIDADE — o que o cliente comprou, o que existe
 * à venda, e quem pediu para sair.
 *
 * Ver `docs/handoffs/BRIEFING-ia-360.md` §4 para o contrato dos campos.
 */
import { declararTools } from "./tipos";

export const TOOLS_COMERCIO = declararTools([
  {
    name: "crm_list_contact_orders",
    category: "read",
    rotulo: "Ver as compras do cliente",
    explicacao:
      "Mostra o que este cliente já comprou, quanto pagou e como está a entrega, para o assistente não prometer prazo no escuro nem repetir uma oferta já aceita.",
    oQueToca: "Compras do cliente",
    risco: "seguro",
    pacotes: ["vender", "atender"],
  },
  {
    name: "crm_search_products",
    category: "read",
    rotulo: "Procurar produto no cardápio",
    explicacao:
      "Busca um produto pelo nome e devolve descrição, preço e disponibilidade do cardápio oficial do estabelecimento.",
    oQueToca: "Cardápio, produtos, preços e disponibilidade",
    risco: "seguro",
    pacotes: ["vender", "atender"],
  },
  {
    name: "crm_search_food_products",
    category: "read",
    rotulo: "Procurar produto do cardápio",
    explicacao: "Busca itens do cardápio Foodservice da própria empresa e devolve preço, disponibilidade e adicionais para responder com os dados cadastrados.",
    oQueToca: "Cardápio Foodservice",
    risco: "seguro",
    pacotes: ["vender", "atender"],
  },
  {
    name: "crm_list_privacy_requests",
    category: "read",
    rotulo: "Ver pedidos de privacidade",
    explicacao:
      "Mostra quem pediu para exportar ou apagar os próprios dados e qual o prazo, para o assistente parar de insistir com quem pediu para sair.",
    oQueToca: "Privacidade e dados do cliente",
    risco: "seguro",
    pacotes: ["organizar", "atender"],
  },
]);
