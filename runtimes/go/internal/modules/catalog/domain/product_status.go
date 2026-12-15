package domain

type ProductStatus string

const (
	ProductStatusDraft        ProductStatus = "Draft"
	ProductStatusActive       ProductStatus = "Active"
	ProductStatusDiscontinued ProductStatus = "Discontinued"
)
