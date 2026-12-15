package domain

type ShipmentStatus string

const (
	ShipmentStatusPending    ShipmentStatus = "Pending"
	ShipmentStatusPicking    ShipmentStatus = "Picking"
	ShipmentStatusPacked     ShipmentStatus = "Packed"
	ShipmentStatusDispatched ShipmentStatus = "Dispatched"
	ShipmentStatusDelivered  ShipmentStatus = "Delivered"
	ShipmentStatusCancelled  ShipmentStatus = "Cancelled"
)
