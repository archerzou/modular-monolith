package domain

import "strings"

type Role string

const (
	RoleAdmin             Role = "Admin"
	RoleCatalogManager    Role = "CatalogManager"
	RoleWarehouseOperator Role = "WarehouseOperator"
	RoleCustomer          Role = "Customer"
)

func RoleFromName(name string) (Role, bool) {
	switch strings.TrimSpace(name) {
	case string(RoleAdmin):
		return RoleAdmin, true
	case string(RoleCatalogManager):
		return RoleCatalogManager, true
	case string(RoleWarehouseOperator):
		return RoleWarehouseOperator, true
	case string(RoleCustomer):
		return RoleCustomer, true
	default:
		return "", false
	}
}
