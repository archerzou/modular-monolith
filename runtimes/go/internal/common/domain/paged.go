package domain

import "math"

// PagedList wraps paginated query projections in the exact wire contract.
type PagedList[T any] struct {
	Items           []T  `json:"items"`
	Page            int  `json:"page"`
	PageSize        int  `json:"pageSize"`
	TotalCount      int  `json:"totalCount"`
	HasNextPage     bool `json:"hasNextPage"`
	HasPreviousPage bool `json:"hasPreviousPage"`
}

func NewPagedList[T any](items []T, page, pageSize, totalCount int) PagedList[T] {
	if items == nil {
		items = make([]T, 0)
	}
	return PagedList[T]{
		Items:           items,
		Page:            page,
		PageSize:        pageSize,
		TotalCount:      totalCount,
		HasNextPage:     page*pageSize < totalCount,
		HasPreviousPage: page > 1,
	}
}

// DefaultPageSize and MaxPageSize bound every paged list endpoint.
const (
	DefaultPageSize = 25
	MaxPageSize     = 100
	// MaxPage is the largest page a client can ask for: the int32 range of the other runtimes.
	MaxPage = math.MaxInt32
)

// NormalizePaging clamps a requested page to 1..MaxPage and the page size to 1..MaxPageSize, so the offset
// and the next-page check can never overflow.
func NormalizePaging(page, pageSize int) (int, int, int) {
	page = min(max(page, 1), MaxPage)
	pageSize = min(max(pageSize, 1), MaxPageSize)
	return page, pageSize, (page - 1) * pageSize
}
