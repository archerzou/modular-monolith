using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ModularMonolith.Modules.Orders.Database.Migrations;

/// <inheritdoc />
public partial class _20261210151531_InitialCreate : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.EnsureSchema(
            name: "orders");

        migrationBuilder.CreateTable(
            name: "customers",
            schema: "orders",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                email = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: false),
                first_name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                last_name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                created_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                profile_updated_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_customers", x => x.id);
            });

        migrationBuilder.CreateTable(
            name: "inbox_message_consumers",
            schema: "orders",
            columns: table => new
            {
                inbox_message_id = table.Column<Guid>(type: "uuid", nullable: false),
                name = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_inbox_message_consumers", x => new { x.inbox_message_id, x.name });
            });

        migrationBuilder.CreateTable(
            name: "inbox_messages",
            schema: "orders",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                type = table.Column<string>(type: "character varying(300)", maxLength: 300, nullable: false),
                content = table.Column<string>(type: "jsonb", nullable: false),
                occurred_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                processed_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_inbox_messages", x => x.id);
            });

        migrationBuilder.CreateTable(
            name: "orders",
            schema: "orders",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                order_number = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: false),
                customer_id = table.Column<Guid>(type: "uuid", nullable: false),
                customer_name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false),
                customer_email = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: false),
                shipping_street = table.Column<string>(type: "character varying(250)", maxLength: 250, nullable: false),
                shipping_city = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                shipping_country = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                shipping_postal_code = table.Column<string>(type: "character varying(30)", maxLength: 30, nullable: false),
                currency = table.Column<string>(type: "character varying(3)", maxLength: 3, nullable: false),
                total_amount = table.Column<decimal>(type: "numeric(18,2)", precision: 18, scale: 2, nullable: false),
                status = table.Column<string>(type: "character varying(30)", maxLength: 30, nullable: false),
                carrier = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: true),
                tracking_code = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: true),
                rejection_reason = table.Column<string>(type: "character varying(1000)", maxLength: 1000, nullable: true),
                cancellation_reason = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                idempotency_key = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: true),
                fulfilment_started_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                created_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                updated_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_orders", x => x.id);
                table.CheckConstraint("ck_orders_status", "status IN ('PendingStock', 'Confirmed', 'Shipped', 'Delivered', 'StockRejected', 'Cancelled')");
                table.CheckConstraint("ck_orders_total_amount", "total_amount >= 0");
            });

        migrationBuilder.CreateTable(
            name: "outbox_message_consumers",
            schema: "orders",
            columns: table => new
            {
                outbox_message_id = table.Column<Guid>(type: "uuid", nullable: false),
                name = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_outbox_message_consumers", x => new { x.outbox_message_id, x.name });
            });

        migrationBuilder.CreateTable(
            name: "outbox_messages",
            schema: "orders",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                type = table.Column<string>(type: "character varying(300)", maxLength: 300, nullable: false),
                content = table.Column<string>(type: "jsonb", nullable: false),
                trace_parent = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: true),
                occurred_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                processed_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                error = table.Column<string>(type: "character varying(2000)", maxLength: 2000, nullable: true),
                attempt_count = table.Column<int>(type: "integer", nullable: false, defaultValue: 0),
                next_attempt_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_outbox_messages", x => x.id);
            });

        migrationBuilder.CreateTable(
            name: "order_items",
            schema: "orders",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                order_id = table.Column<Guid>(type: "uuid", nullable: false),
                product_id = table.Column<Guid>(type: "uuid", nullable: false),
                sku = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: false),
                product_name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false),
                quantity = table.Column<int>(type: "integer", nullable: false),
                unit_price = table.Column<decimal>(type: "numeric(18,2)", precision: 18, scale: 2, nullable: false),
                line_total = table.Column<decimal>(type: "numeric(18,2)", precision: 18, scale: 2, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_order_items", x => x.id);
                table.CheckConstraint("ck_order_items_line_total", "line_total >= 0");
                table.CheckConstraint("ck_order_items_quantity", "quantity > 0");
                table.CheckConstraint("ck_order_items_unit_price", "unit_price >= 0");
                table.ForeignKey(
                    name: "fk_order_items_orders_order_id",
                    column: x => x.order_id,
                    principalSchema: "orders",
                    principalTable: "orders",
                    principalColumn: "id",
                    onDelete: ReferentialAction.Cascade);
            });

        migrationBuilder.CreateIndex(
            name: "ix_customers_email",
            schema: "orders",
            table: "customers",
            column: "email");

        migrationBuilder.CreateIndex(
            name: "ix_inbox_messages_processed_on_utc",
            schema: "orders",
            table: "inbox_messages",
            column: "processed_on_utc");

        migrationBuilder.CreateIndex(
            name: "ix_order_items_order_id",
            schema: "orders",
            table: "order_items",
            column: "order_id");

        migrationBuilder.CreateIndex(
            name: "ix_orders_created_at_utc",
            schema: "orders",
            table: "orders",
            column: "created_at_utc");

        migrationBuilder.CreateIndex(
            name: "ix_orders_customer_id_created_at_utc",
            schema: "orders",
            table: "orders",
            columns: new[] { "customer_id", "created_at_utc" });

        migrationBuilder.CreateIndex(
            name: "ix_orders_customer_id_idempotency_key",
            schema: "orders",
            table: "orders",
            columns: new[] { "customer_id", "idempotency_key" },
            unique: true,
            filter: "idempotency_key IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_orders_order_number",
            schema: "orders",
            table: "orders",
            column: "order_number",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_orders_status",
            schema: "orders",
            table: "orders",
            column: "status");

        migrationBuilder.CreateIndex(
            name: "ix_outbox_messages_pending",
            schema: "orders",
            table: "outbox_messages",
            column: "occurred_on_utc",
            filter: "processed_on_utc IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_outbox_messages_processed_on_utc",
            schema: "orders",
            table: "outbox_messages",
            column: "processed_on_utc",
            filter: "processed_on_utc IS NOT NULL");
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropTable(
            name: "customers",
            schema: "orders");

        migrationBuilder.DropTable(
            name: "inbox_message_consumers",
            schema: "orders");

        migrationBuilder.DropTable(
            name: "inbox_messages",
            schema: "orders");

        migrationBuilder.DropTable(
            name: "order_items",
            schema: "orders");

        migrationBuilder.DropTable(
            name: "outbox_message_consumers",
            schema: "orders");

        migrationBuilder.DropTable(
            name: "outbox_messages",
            schema: "orders");

        migrationBuilder.DropTable(
            name: "orders",
            schema: "orders");
    }
}
