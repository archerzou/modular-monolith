package common_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
)

func TestUserPermissionsPagedListTopicAndTraceParent(t *testing.T) {
	up := auth.UserPermissions{
		UserID:      uuid.New(),
		Permissions: map[string]struct{}{"orders:read": {}},
	}
	if !up.Has("orders:read") || up.Has("orders:manage") {
		t.Fatal("unexpected UserPermissions.Has result")
	}

	emptyPage := domain.NewPagedList[string](nil, 1, 10, 0)
	if emptyPage.Items == nil || len(emptyPage.Items) != 0 || emptyPage.HasNextPage || emptyPage.HasPreviousPage {
		t.Fatalf("unexpected empty paged list: %+v", emptyPage)
	}

	midPage := domain.NewPagedList([]string{"a", "b"}, 2, 2, 5)
	if !midPage.HasNextPage || !midPage.HasPreviousPage || midPage.TotalCount != 5 {
		t.Fatalf("unexpected mid paged list: %+v", midPage)
	}

	if got := eventbus.BuildTopicName("  OrderPlacedIntegrationEvent "); got != "order-placed" {
		t.Fatalf("BuildTopicName got %q", got)
	}
	if got := eventbus.BuildTopicName("IntegrationEvent"); got != "integration-event" {
		t.Fatalf("BuildTopicName(IntegrationEvent) got %q", got)
	}
	if got := eventbus.BuildTopicName("CustomTopic"); got != "custom-topic" {
		t.Fatalf("BuildTopicName(CustomTopic) got %q", got)
	}

	//nolint:staticcheck // intentionally verifying nil-context defensive handling
	var nilCtx context.Context
	if got := common.TraceParentFromContext(nilCtx); got != "" {
		t.Fatalf("expected empty traceparent for nil ctx, got %q", got)
	}

	baseCtx := context.Background()
	if got := common.TraceParentFromContext(baseCtx); got != "" {
		t.Fatalf("expected empty traceparent for unset ctx, got %q", got)
	}
	sameCtx := common.WithTraceParent(baseCtx, "   ")
	if sameCtx != baseCtx {
		t.Fatal("expected blank traceparent to return original context")
	}

	const tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	withTP := common.WithTraceParent(baseCtx, tp)
	if got := common.TraceParentFromContext(withTP); got != tp {
		t.Fatalf("TraceParentFromContext = %q, want %q", got, tp)
	}
}

func TestQueryFilterNumbersPlaceholdersInArgumentOrder(t *testing.T) {
	var none common.QueryFilter
	if none.Where() != "" || len(none.Args()) != 0 || none.Placeholder(1) != "$1" {
		t.Fatalf("an empty filter adds nothing: %q %v", none.Where(), none.Args())
	}

	var filter common.QueryFilter
	filter.AddValue("p.status = $?", "Active")
	filter.Add("NOT p.hidden")
	filter.AddValue("(p.name ILIKE $? OR p.sku ILIKE $?)", "%x%")
	if got := filter.Where(); got != "WHERE p.status = $1 AND NOT p.hidden AND (p.name ILIKE $2 OR p.sku ILIKE $2)" {
		t.Fatalf("unexpected WHERE clause: %q", got)
	}
	if filter.Placeholder(1) != "$3" || filter.Placeholder(2) != "$4" {
		t.Fatalf("paging placeholders must follow the filter's: %s %s", filter.Placeholder(1), filter.Placeholder(2))
	}
	args := filter.Args(25, 50)
	if len(args) != 4 || args[0] != "Active" || args[1] != "%x%" || args[2] != 25 || args[3] != 50 {
		t.Fatalf("unexpected arguments: %v", args)
	}
	// Each call returns its own slice: the count and the page of one batch take different arguments.
	if count := filter.Args(); len(count) != 2 || len(args) != 4 {
		t.Fatalf("unexpected count arguments: %v", count)
	}
}
