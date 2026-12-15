package features

import "testing"

func TestDemoOpeningStockIsOnlyGivenWhenEnabled(t *testing.T) {
	var missing *DemoOpeningStock
	if q, r := missing.For("SRV-BLADE-X2"); q != 0 || r != 0 {
		t.Fatalf("nil opening stock must be empty, got %d/%d", q, r)
	}
	stock := &DemoOpeningStock{}
	if q, _ := stock.For("SRV-BLADE-X2"); q != 0 {
		t.Fatalf("disabled opening stock must be empty, got %d", q)
	}
	stock.Enable()
	if q, r := stock.For(" srv-blade-x2 "); q != 18 || r != 5 {
		t.Fatalf("unexpected demo opening stock %d/%d", q, r)
	}
	if q, r := stock.For("UNKNOWN"); q != 0 || r != 0 {
		t.Fatalf("unknown SKUs start empty, got %d/%d", q, r)
	}
}
