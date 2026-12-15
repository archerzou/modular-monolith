package features

import (
	"strings"
	"sync/atomic"
)

type openingStock struct {
	quantity         int
	reorderThreshold int
}

// DemoOpeningStock is the warehouse's opening count for the demo catalog. Stock levels belong to Inventory,
// so a newly published product starts empty unless the demo workspace is being seeded.
type DemoOpeningStock struct {
	enabled atomic.Bool
}

var demoOpeningStockBySKU = map[string]openingStock{
	"SRV-BLADE-X2": {18, 5},
	"GPU-MOD-H200": {2, 3},
	"SW-TOR-400G":  {12, 4},
	"OPT-QSFP-DD":  {60, 15},
	"EDG-GW-PRO":   {24, 6},
	"EDG-NPU-MINI": {15, 5},
}

// Enable turns on the demo opening stock; the host calls it only when it seeds demo data.
func (d *DemoOpeningStock) Enable() { d.enabled.Store(true) }

// For returns the opening quantity and reorder threshold for a SKU, or zeros.
func (d *DemoOpeningStock) For(sku string) (int, int) {
	if d == nil || !d.enabled.Load() {
		return 0, 0
	}
	stock := demoOpeningStockBySKU[strings.ToUpper(strings.TrimSpace(sku))]
	return stock.quantity, stock.reorderThreshold
}
