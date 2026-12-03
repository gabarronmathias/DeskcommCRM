import { describe, expect, it } from 'vitest';

import { removeMcpToolsReplacedByNative } from './mcp-tools';

describe('MCP/native tool overlap', () => {
  it('uses the native full-catalog search instead of the duplicate MCP product search', () => {
    expect(removeMcpToolsReplacedByNative(
      ['crm_search_food_products', 'crm_update_lead', 'crm_send_whatsapp_message'],
      ['foodservice_search_catalog'],
    )).toEqual(['crm_update_lead', 'crm_send_whatsapp_message']);
  });

  it('preserves the configured MCP product search when no native equivalent is mounted', () => {
    expect(removeMcpToolsReplacedByNative(
      ['crm_search_food_products', 'crm_update_lead'],
      ['send_message'],
    )).toEqual(['crm_search_food_products', 'crm_update_lead']);
  });
});
