package domain

type ReservationStatus string

const (
	ReservationStatusReserved  ReservationStatus = "Reserved"
	ReservationStatusCommitted ReservationStatus = "Committed"
	ReservationStatusReleased  ReservationStatus = "Released"
	ReservationStatusRejected  ReservationStatus = "Rejected"
)
