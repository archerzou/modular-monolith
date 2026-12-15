/**
 * Opening stock for the demo catalog. Inventory owns stock levels and reorder thresholds, so the demo seed
 * says here, by SKU, what the warehouse holds when each demo product is first provisioned. Every other
 * product starts empty and is stocked through restocks and supplier purchase orders.
 */
const DEMO_LEVELS: ReadonlyMap<string, { readonly quantity: number; readonly reorderThreshold: number }> = new Map([
  ["SRV-BLADE-X2", { quantity: 18, reorderThreshold: 5 }],
  ["GPU-MOD-H200", { quantity: 2, reorderThreshold: 3 }],
  ["SW-TOR-400G", { quantity: 12, reorderThreshold: 4 }],
  ["OPT-QSFP-DD", { quantity: 60, reorderThreshold: 15 }],
  ["EDG-GW-PRO", { quantity: 24, reorderThreshold: 6 }],
  ["EDG-NPU-MINI", { quantity: 15, reorderThreshold: 5 }],
]);

export class DemoOpeningStock {
  private enabled = false;

  /** Turns on the demo opening stock; the host calls it only when it seeds demo data. */
  public enable(): void {
    this.enabled = true;
  }

  /** The opening quantity and reorder threshold for a SKU, or zeros. */
  public for(sku: string): { readonly quantity: number; readonly reorderThreshold: number } {
    const level = this.enabled ? DEMO_LEVELS.get(sku.trim().toUpperCase()) : undefined;
    return level ?? { quantity: 0, reorderThreshold: 0 };
  }
}
