package catalog

import (
	"context"
	"log"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/features"
)

// SeedDemoCatalog creates the demo categories and products when the catalog is empty.
func (m *Module) SeedDemoCatalog(ctx context.Context) error {
	catsRes, err := m.getCategories.Handle(ctx, features.GetCategoriesQuery{})
	if err != nil {
		return err
	}
	if catsRes.IsSuccess() && len(catsRes.Value()) == 0 {
		log.Println("Seeding initial B2B catalog...")

		computeCat, err := m.createCategory.Handle(ctx, features.CreateCategoryCommand{
			Slug:        "compute-nodes",
			Name:        "Compute & Rack Nodes",
			Description: "High-density rack servers and AI inference blade units.",
		})
		if err != nil {
			return err
		}

		networkCat, err := m.createCategory.Handle(ctx, features.CreateCategoryCommand{
			Slug:        "optical-networking",
			Name:        "Optical Networking",
			Description: "Top-of-rack switches, transceivers, and low-latency interconnects.",
		})
		if err != nil {
			return err
		}

		edgeCat, err := m.createCategory.Handle(ctx, features.CreateCategoryCommand{
			Slug:        "industrial-edge",
			Name:        "Industrial Edge Gateways",
			Description: "Ruggedized telemetry gateways and DIN-rail sensor controllers.",
		})
		if err != nil {
			return err
		}

		if computeCat.IsSuccess() {
			_, _ = m.createProduct.Handle(ctx, features.CreateProductCommand{
				CategoryID:         computeCat.Value(),
				SKU:                "SRV-BLADE-X2",
				Name:               "Rackmount Blade Server X2 (64-Core)",
				Description:        "Dual-socket 2U rackmount compute node with redundant NVMe bays.",
				UnitPrice:          domain.MustMoney("4250.00"),
				Currency:           "USD",
				WeightGrams:        14800,
				PublishImmediately: true,
			})
			_, _ = m.createProduct.Handle(ctx, features.CreateProductCommand{
				CategoryID:         computeCat.Value(),
				SKU:                "GPU-MOD-H200",
				Name:               "Tensor Accelerator Module 141GB",
				Description:        "High-bandwidth PCIe Gen5 inference accelerator card — scarce allocation.",
				UnitPrice:          domain.MustMoney("8900.00"),
				Currency:           "USD",
				WeightGrams:        3200,
				PublishImmediately: true,
			})
		}

		if networkCat.IsSuccess() {
			_, _ = m.createProduct.Handle(ctx, features.CreateProductCommand{
				CategoryID:         networkCat.Value(),
				SKU:                "SW-TOR-400G",
				Name:               "32-Port 400GbE Top-of-Rack Switch",
				Description:        "Non-blocking L2/L3 spine-leaf optical switch with redundant PSUs.",
				UnitPrice:          domain.MustMoney("6100.00"),
				Currency:           "USD",
				WeightGrams:        9400,
				PublishImmediately: true,
			})
			_, _ = m.createProduct.Handle(ctx, features.CreateProductCommand{
				CategoryID:         networkCat.Value(),
				SKU:                "OPT-QSFP-DD",
				Name:               "400G QSFP-DD Optical Transceiver",
				Description:        "Single-mode 2km optical transceiver module for data center fabrics.",
				UnitPrice:          domain.MustMoney("390.00"),
				Currency:           "USD",
				WeightGrams:        180,
				PublishImmediately: true,
			})
		}

		if edgeCat.IsSuccess() {
			_, _ = m.createProduct.Handle(ctx, features.CreateProductCommand{
				CategoryID:         edgeCat.Value(),
				SKU:                "EDG-GW-PRO",
				Name:               "Rugged Industrial Telemetry Gateway",
				Description:        "IP67 fanless edge controller with dual LTE/5G uplink and Modbus/OPC-UA.",
				UnitPrice:          domain.MustMoney("1150.00"),
				Currency:           "USD",
				WeightGrams:        2100,
				PublishImmediately: true,
			})
			_, _ = m.createProduct.Handle(ctx, features.CreateProductCommand{
				CategoryID:         edgeCat.Value(),
				SKU:                "EDG-NPU-MINI",
				Name:               "Compact Vision Edge Unit (Draft)",
				Description:        "Next-generation DIN-rail optical inspection unit awaiting final QA sign-off.",
				UnitPrice:          domain.MustMoney("780.00"),
				Currency:           "USD",
				WeightGrams:        950,
				PublishImmediately: false,
			})
		}
	}

	return nil
}
